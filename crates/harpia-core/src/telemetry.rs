use std::cell::Cell;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    TelemetryDomain, TelemetryIngestItem, TelemetryLevel, TelemetryLogEntry,
    TelemetryMetricSummary, TelemetryProcessStats, TelemetryQueryParams, TelemetryQueryResult,
    TelemetrySnapshot, TelemetrySource,
};
use serde::Serialize;
use serde_json::{Map, Value};
use tracing::field::{Field, Visit};
use tracing_subscriber::Layer;

use crate::diagnostics::redact_sensitive_text;

const DEFAULT_RING_BUFFER_CAP: usize = 5_000;
const METRIC_WINDOW_CAP: usize = 256;
const SINK_CHANNEL_CAP: usize = 2_048;
const LOG_ROTATE_BYTES: u64 = 10 * 1024 * 1024;
const SLOW_OP_THRESHOLD_MS: f64 = 100.0;
const MAX_SLOW_OPS_IN_SNAPSHOT: usize = 50;
const MAX_RECENT_LOGS_IN_SNAPSHOT: usize = 200;
const DEFAULT_QUERY_LIMIT: usize = 200;
const MAX_QUERY_LIMIT: usize = 2_000;

thread_local! {
    static IN_TELEMETRY_LAYER: Cell<bool> = const { Cell::new(false) };
}

static GLOBAL_TELEMETRY: RwLock<Option<Weak<TelemetryEngine>>> = RwLock::new(None);

/// Registers the process-wide telemetry engine so low-level subsystems (like Git subprocesses)
/// can report durations without threading an `Arc<TelemetryEngine>` through every call site.
pub fn register_global_telemetry(engine: &Arc<TelemetryEngine>) {
    if let Ok(mut guard) = GLOBAL_TELEMETRY.write() {
        *guard = Some(Arc::downgrade(engine));
    }
}

/// Records a timed operation against the globally registered `TelemetryEngine`, if any.
pub fn global_record_duration(
    source: TelemetrySource,
    domain: TelemetryDomain,
    event: impl Into<String>,
    duration_ms: f64,
    ok: bool,
    message: impl Into<String>,
    attributes: Value,
) {
    let engine = GLOBAL_TELEMETRY
        .read()
        .ok()
        .and_then(|guard| guard.as_ref().and_then(Weak::upgrade));
    if let Some(engine) = engine {
        let _ = engine.record_duration(source, domain, event, duration_ms, ok, message, attributes);
    }
}

/// Extension point for telemetry output sinks (local JSONL today, Sentry / OTLP in the future).
pub trait TelemetrySink: Send + Sync {
    fn write_entry(&self, entry: &TelemetryLogEntry);
    fn flush(&self);
}

enum SinkCommand {
    Write(Box<TelemetryLogEntry>),
    WriteMetricsSnapshot {
        storage_dir: PathBuf,
        metrics_path: PathBuf,
        payload: serde_json::Value,
    },
    Flush(mpsc::SyncSender<()>),
    Clear,
    Shutdown,
}

/// Non-blocking local JSONL file sink with 10 MB rotation to `logs.1.jsonl`.
pub struct LocalJsonlSink {
    log_path: PathBuf,
    tx: mpsc::SyncSender<SinkCommand>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl std::fmt::Debug for LocalJsonlSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalJsonlSink")
            .field("log_path", &self.log_path)
            .finish()
    }
}

impl LocalJsonlSink {
    pub fn new(storage_dir: &Path) -> Self {
        let log_path = storage_dir.join("logs.jsonl");
        let rotated_path = storage_dir.join("logs.1.jsonl");
        let dir_owned = storage_dir.to_path_buf();
        let path_owned = log_path.clone();

        let (tx, rx) = mpsc::sync_channel::<SinkCommand>(SINK_CHANNEL_CAP);
        let handle = thread::Builder::new()
            .name("harpia-telemetry-sink".to_owned())
            .spawn(move || {
                // Open lazily on first write so read-only commands (e.g. `harpia doctor`
                // or remote `--url` invocations) never create an unused local instance dir.
                let mut writer: Option<BufWriter<File>> = None;
                while let Ok(cmd) = rx.recv() {
                    match cmd {
                        SinkCommand::Write(entry) => {
                            if let Ok(line) = serde_json::to_string(&*entry) {
                                if should_rotate(&path_owned) {
                                    if let Some(mut w) = writer.take() {
                                        let _ = w.flush();
                                    }
                                    let _ = fs::rename(&path_owned, &rotated_path);
                                    writer = open_jsonl_writer(&dir_owned, &path_owned);
                                }
                                if writer.is_none() {
                                    writer = open_jsonl_writer(&dir_owned, &path_owned);
                                }
                                if let Some(ref mut w) = writer
                                    && writeln!(w, "{line}").is_err()
                                {
                                    writer = None;
                                }
                            }
                        }
                        SinkCommand::WriteMetricsSnapshot {
                            storage_dir,
                            metrics_path,
                            payload,
                        } => {
                            if fs::create_dir_all(&storage_dir).is_ok()
                                && let Ok(bytes) = serde_json::to_vec_pretty(&payload)
                            {
                                let tmp_path = storage_dir.join(format!(
                                    "metrics-snapshot.{}.sink.tmp",
                                    std::process::id()
                                ));
                                if fs::write(&tmp_path, bytes).is_ok() {
                                    let _ = fs::rename(&tmp_path, &metrics_path);
                                }
                            }
                        }
                        SinkCommand::Flush(ack) => {
                            if let Some(ref mut w) = writer {
                                let _ = w.flush();
                            }
                            let _ = ack.send(());
                        }
                        SinkCommand::Clear => {
                            if let Some(mut w) = writer.take() {
                                let _ = w.flush();
                            }
                            let _ = fs::remove_file(&path_owned);
                            let _ = fs::remove_file(&rotated_path);
                            let _ = fs::remove_file(dir_owned.join("metrics-snapshot.json"));
                            writer = open_jsonl_writer(&dir_owned, &path_owned);
                        }
                        SinkCommand::Shutdown => {
                            if let Some(ref mut w) = writer {
                                let _ = w.flush();
                            }
                            break;
                        }
                    }
                }
            })
            .ok();

        Self {
            log_path,
            tx,
            worker: Mutex::new(handle),
        }
    }

    pub fn clear_file(&self) {
        let _ = self.tx.try_send(SinkCommand::Clear);
    }

    pub fn write_metrics_snapshot_async(
        &self,
        storage_dir: PathBuf,
        metrics_path: PathBuf,
        payload: serde_json::Value,
    ) {
        let _ = self.tx.try_send(SinkCommand::WriteMetricsSnapshot {
            storage_dir,
            metrics_path,
            payload,
        });
    }
}

impl TelemetrySink for LocalJsonlSink {
    fn write_entry(&self, entry: &TelemetryLogEntry) {
        // Offload JSON serialization and file I/O to the background sink thread so hot RPC paths
        // never pay `serde_json::to_string` allocation cost.
        let _ = self
            .tx
            .try_send(SinkCommand::Write(Box::new(entry.clone())));
    }

    fn flush(&self) {
        let (ack_tx, ack_rx) = mpsc::sync_channel::<()>(1);
        if self.tx.send(SinkCommand::Flush(ack_tx)).is_ok() {
            let _ = ack_rx.recv();
        }
    }
}

impl Drop for LocalJsonlSink {
    fn drop(&mut self) {
        let _ = self.tx.try_send(SinkCommand::Shutdown);
        if let Ok(mut guard) = self.worker.lock()
            && let Some(handle) = guard.take()
        {
            let _ = handle.join();
        }
    }
}

fn open_jsonl_writer(dir: &Path, path: &Path) -> Option<BufWriter<File>> {
    fs::create_dir_all(dir).ok()?;
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .ok()?;
    Some(BufWriter::new(file))
}

fn should_rotate(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.len() >= LOG_ROTATE_BYTES)
        .unwrap_or(false)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct MetricKey {
    source: TelemetrySource,
    domain: TelemetryDomain,
    name: String,
}

impl MetricKey {
    fn formatted(&self) -> String {
        format!(
            "{}:{}:{}",
            self.source.as_str(),
            self.domain.as_str(),
            self.name
        )
    }
}

#[derive(Debug)]
struct MetricBucket {
    count: u64,
    error_count: u64,
    total_ms: f64,
    min_ms: f64,
    max_ms: f64,
    last_ms: f64,
    last_timestamp_ms: u64,
    samples: VecDeque<f64>,
}

impl MetricBucket {
    fn new(duration_ms: f64, is_error: bool, timestamp_ms: u64) -> Self {
        let mut samples = VecDeque::with_capacity(METRIC_WINDOW_CAP);
        samples.push_back(duration_ms);
        Self {
            count: 1,
            error_count: u64::from(is_error),
            total_ms: duration_ms,
            min_ms: duration_ms,
            max_ms: duration_ms,
            last_ms: duration_ms,
            last_timestamp_ms: timestamp_ms,
            samples,
        }
    }

    fn update(&mut self, duration_ms: f64, is_error: bool, timestamp_ms: u64) {
        self.count = self.count.saturating_add(1);
        if is_error {
            self.error_count = self.error_count.saturating_add(1);
        }
        self.total_ms += duration_ms;
        if duration_ms < self.min_ms {
            self.min_ms = duration_ms;
        }
        if duration_ms > self.max_ms {
            self.max_ms = duration_ms;
        }
        self.last_ms = duration_ms;
        self.last_timestamp_ms = timestamp_ms;
        if self.samples.len() >= METRIC_WINDOW_CAP {
            self.samples.pop_front();
        }
        self.samples.push_back(duration_ms);
    }

    fn to_summary(&self, key: &MetricKey) -> TelemetryMetricSummary {
        let mut sorted: Vec<f64> = self.samples.iter().copied().collect();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let avg_ms = if self.count > 0 {
            self.total_ms / (self.count as f64)
        } else {
            0.0
        };
        TelemetryMetricSummary {
            key: key.formatted(),
            source: key.source,
            domain: key.domain,
            name: key.name.clone(),
            count: self.count,
            error_count: self.error_count,
            total_ms: self.total_ms,
            avg_ms,
            min_ms: self.min_ms,
            p50_ms: percentile(&sorted, 50.0),
            p95_ms: percentile(&sorted, 95.0),
            p99_ms: percentile(&sorted, 99.0),
            max_ms: self.max_ms,
            last_ms: self.last_ms,
            last_timestamp_ms: self.last_timestamp_ms,
        }
    }
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let clamped = p.clamp(0.0, 100.0);
    let rank = (clamped / 100.0) * ((sorted.len() - 1) as f64);
    let lower = rank.floor() as usize;
    let upper = rank.ceil() as usize;
    let weight = rank - (lower as f64);
    let lo = sorted[lower.min(sorted.len() - 1)];
    let hi = sorted[upper.min(sorted.len() - 1)];
    lo + (hi - lo) * weight
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryExportResult {
    pub storage_dir: String,
    pub log_file_path: String,
    pub metrics_file_path: String,
    pub entry_count: usize,
}

struct TelemetryState {
    logs: VecDeque<TelemetryLogEntry>,
    metrics: HashMap<MetricKey, MetricBucket>,
    metric_updates_since_dump: u64,
}

pub struct TelemetryEngine {
    storage_dir: PathBuf,
    log_file_path: PathBuf,
    metrics_file_path: PathBuf,
    ring_cap: usize,
    session_started_at_ms: u64,
    started_at: Instant,
    next_id: AtomicU64,
    total_logs: AtomicU64,
    total_errors: AtomicU64,
    total_warnings: AtomicU64,
    state: Mutex<TelemetryState>,
    local_sink: Option<Arc<LocalJsonlSink>>,
    sinks: RwLock<Vec<Arc<dyn TelemetrySink>>>,
}

impl std::fmt::Debug for TelemetryEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TelemetryEngine")
            .field("storage_dir", &self.storage_dir)
            .field("ring_cap", &self.ring_cap)
            .finish()
    }
}

impl TelemetryEngine {
    pub fn new(storage_dir: PathBuf) -> Self {
        Self::with_capacity(storage_dir, DEFAULT_RING_BUFFER_CAP)
    }

    pub fn with_capacity(storage_dir: PathBuf, ring_cap: usize) -> Self {
        let cap = ring_cap.max(1);
        let log_file_path = storage_dir.join("logs.jsonl");
        let metrics_file_path = storage_dir.join("metrics-snapshot.json");
        let local_sink = Arc::new(LocalJsonlSink::new(&storage_dir));
        let sinks: Vec<Arc<dyn TelemetrySink>> =
            vec![Arc::clone(&local_sink) as Arc<dyn TelemetrySink>];

        Self {
            storage_dir,
            log_file_path,
            metrics_file_path,
            ring_cap: cap,
            session_started_at_ms: now_ms(),
            started_at: Instant::now(),
            next_id: AtomicU64::new(1),
            total_logs: AtomicU64::new(0),
            total_errors: AtomicU64::new(0),
            total_warnings: AtomicU64::new(0),
            state: Mutex::new(TelemetryState {
                logs: VecDeque::with_capacity(cap.min(DEFAULT_RING_BUFFER_CAP)),
                metrics: HashMap::new(),
                metric_updates_since_dump: 0,
            }),
            local_sink: Some(local_sink),
            sinks: RwLock::new(sinks),
        }
    }

    pub fn add_sink(&self, sink: Arc<dyn TelemetrySink>) {
        if let Ok(mut guard) = self.sinks.write() {
            guard.push(sink);
        }
    }

    pub fn storage_dir(&self) -> &Path {
        &self.storage_dir
    }

    pub fn log_file_path(&self) -> &Path {
        &self.log_file_path
    }

    pub fn metrics_file_path(&self) -> &Path {
        &self.metrics_file_path
    }

    pub fn record(&self, item: TelemetryIngestItem) -> TelemetryLogEntry {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let timestamp_ms = item.timestamp_ms.unwrap_or_else(now_ms);
        let source = item.source.unwrap_or(TelemetrySource::Backend);
        let redacted_message = redact_sensitive_text(&item.message).0;
        let redacted_event = redact_sensitive_text(&item.event).0;
        let sanitized_attrs =
            sanitize_attributes(item.attributes.unwrap_or_else(|| Value::Object(Map::new())));

        let entry = TelemetryLogEntry {
            id,
            timestamp_ms,
            level: item.level,
            source,
            domain: item.domain,
            event: redacted_event,
            message: redacted_message,
            duration_ms: item.duration_ms.filter(|d| d.is_finite() && *d >= 0.0),
            status: item.status.map(|s| redact_sensitive_text(&s).0),
            trace_id: item.trace_id,
            span_id: item.span_id,
            attributes: sanitized_attrs,
        };

        self.total_logs.fetch_add(1, Ordering::Relaxed);
        match entry.level {
            TelemetryLevel::Error => {
                self.total_errors.fetch_add(1, Ordering::Relaxed);
            }
            TelemetryLevel::Warn => {
                self.total_warnings.fetch_add(1, Ordering::Relaxed);
            }
            TelemetryLevel::Trace | TelemetryLevel::Debug | TelemetryLevel::Info => {}
        }

        let mut should_dump_metrics = false;
        let mut metrics_to_dump: Option<Vec<TelemetryMetricSummary>> = None;

        if let Ok(mut state) = self.state.lock() {
            if state.logs.len() >= self.ring_cap {
                state.logs.pop_front();
            }
            state.logs.push_back(entry.clone());

            if let Some(duration_ms) = entry.duration_ms {
                let is_error = entry.level == TelemetryLevel::Error
                    || entry
                        .status
                        .as_deref()
                        .is_some_and(|s| s.eq_ignore_ascii_case("error"));
                let key = MetricKey {
                    source: entry.source,
                    domain: entry.domain,
                    name: entry.event.clone(),
                };
                match state.metrics.get_mut(&key) {
                    Some(bucket) => bucket.update(duration_ms, is_error, entry.timestamp_ms),
                    None => {
                        state.metrics.insert(
                            key,
                            MetricBucket::new(duration_ms, is_error, entry.timestamp_ms),
                        );
                    }
                }
                state.metric_updates_since_dump = state.metric_updates_since_dump.saturating_add(1);
                if state.metric_updates_since_dump >= 64 {
                    state.metric_updates_since_dump = 0;
                    should_dump_metrics = true;
                    metrics_to_dump = Some(collect_sorted_metrics(&state.metrics));
                }
            }
        }

        if let Ok(sinks) = self.sinks.read() {
            for sink in sinks.iter() {
                sink.write_entry(&entry);
            }
        }

        if should_dump_metrics && let Some(metrics) = metrics_to_dump {
            self.enqueue_metrics_snapshot_write(&metrics);
        }

        entry
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_duration(
        &self,
        source: TelemetrySource,
        domain: TelemetryDomain,
        event: impl Into<String>,
        duration_ms: f64,
        ok: bool,
        message: impl Into<String>,
        attributes: Value,
    ) -> TelemetryLogEntry {
        let level = if !ok {
            TelemetryLevel::Error
        } else if duration_ms > SLOW_OP_THRESHOLD_MS {
            TelemetryLevel::Warn
        } else {
            TelemetryLevel::Info
        };
        self.record(TelemetryIngestItem {
            timestamp_ms: Some(now_ms()),
            level,
            source: Some(source),
            domain,
            event: event.into(),
            message: message.into(),
            duration_ms: Some(duration_ms),
            status: Some(if ok { "ok" } else { "error" }.to_owned()),
            trace_id: None,
            span_id: None,
            attributes: Some(attributes),
        })
    }

    pub fn ingest_batch(&self, items: Vec<TelemetryIngestItem>) -> usize {
        let mut accepted = 0usize;
        for mut item in items {
            if item.source.is_none() {
                item.source = Some(TelemetrySource::Frontend);
            }
            self.record(item);
            accepted += 1;
        }
        accepted
    }

    pub fn query(&self, params: TelemetryQueryParams) -> TelemetryQueryResult {
        let limit = params
            .limit
            .unwrap_or(DEFAULT_QUERY_LIMIT)
            .clamp(1, MAX_QUERY_LIMIT);
        let search_lower = params
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);

        let (entries, total_buffered, next_cursor_id) = match self.state.lock() {
            Ok(state) => {
                let total_buffered = state.logs.len();
                let next_cursor_id = state.logs.back().map(|e| e.id).unwrap_or(0);
                let filtered: Vec<TelemetryLogEntry> = state
                    .logs
                    .iter()
                    .filter(|entry| {
                        if let Some(since_id) = params.since_id
                            && entry.id <= since_id
                        {
                            return false;
                        }
                        if let Some(source) = params.source
                            && entry.source != source
                        {
                            return false;
                        }
                        if let Some(min_level) = params.level
                            && entry.level.severity_rank() < min_level.severity_rank()
                        {
                            return false;
                        }
                        if let Some(domain) = params.domain
                            && entry.domain != domain
                        {
                            return false;
                        }
                        if let Some(ref needle) = search_lower {
                            let in_event = entry.event.to_ascii_lowercase().contains(needle);
                            let in_msg = entry.message.to_ascii_lowercase().contains(needle);
                            let in_status = entry
                                .status
                                .as_deref()
                                .is_some_and(|s| s.to_ascii_lowercase().contains(needle));
                            if !(in_event || in_msg || in_status) {
                                return false;
                            }
                        }
                        true
                    })
                    .cloned()
                    .collect();

                let start = filtered.len().saturating_sub(limit);
                (filtered[start..].to_vec(), total_buffered, next_cursor_id)
            }
            Err(_) => (Vec::new(), 0, 0),
        };

        TelemetryQueryResult {
            entries,
            total_buffered,
            next_cursor_id,
            storage_dir: self.storage_dir.to_string_lossy().into_owned(),
            log_file_path: self.log_file_path.to_string_lossy().into_owned(),
        }
    }

    pub fn snapshot(&self, active_pty: usize, active_ws: usize) -> TelemetrySnapshot {
        let (buffered_logs, tracked_metric_keys, metrics, slow_operations, recent_logs) =
            match self.state.lock() {
                Ok(state) => {
                    let buffered_logs = state.logs.len();
                    let tracked_metric_keys = state.metrics.len();
                    let metrics = collect_sorted_metrics(&state.metrics);

                    let mut slow_ops: Vec<TelemetryLogEntry> = state
                        .logs
                        .iter()
                        .filter(|e| e.duration_ms.is_some_and(|d| d >= SLOW_OP_THRESHOLD_MS))
                        .cloned()
                        .collect();
                    slow_ops.sort_by(|a, b| {
                        let da = a.duration_ms.unwrap_or(0.0);
                        let db = b.duration_ms.unwrap_or(0.0);
                        db.total_cmp(&da)
                    });
                    slow_ops.truncate(MAX_SLOW_OPS_IN_SNAPSHOT);

                    let start = state.logs.len().saturating_sub(MAX_RECENT_LOGS_IN_SNAPSHOT);
                    let recent_logs: Vec<TelemetryLogEntry> =
                        state.logs.iter().skip(start).cloned().collect();

                    (
                        buffered_logs,
                        tracked_metric_keys,
                        metrics,
                        slow_ops,
                        recent_logs,
                    )
                }
                Err(_) => (0, 0, Vec::new(), Vec::new(), Vec::new()),
            };

        TelemetrySnapshot {
            storage_dir: self.storage_dir.to_string_lossy().into_owned(),
            log_file_path: self.log_file_path.to_string_lossy().into_owned(),
            metrics_file_path: self.metrics_file_path.to_string_lossy().into_owned(),
            session_started_at_ms: self.session_started_at_ms,
            uptime_ms: u64::try_from(self.started_at.elapsed().as_millis()).unwrap_or(u64::MAX),
            total_logs: self.total_logs.load(Ordering::Relaxed),
            total_errors: self.total_errors.load(Ordering::Relaxed),
            total_warnings: self.total_warnings.load(Ordering::Relaxed),
            slow_operations,
            metrics,
            recent_logs,
            process_stats: TelemetryProcessStats {
                rss_bytes: read_process_rss_bytes(),
                active_pty_count: active_pty,
                active_workspace_count: active_ws,
                buffered_logs,
                tracked_metric_keys,
            },
        }
    }

    pub fn clear(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.logs.clear();
            state.metrics.clear();
            state.metric_updates_since_dump = 0;
        }
        self.total_logs.store(0, Ordering::Relaxed);
        self.total_errors.store(0, Ordering::Relaxed);
        self.total_warnings.store(0, Ordering::Relaxed);
        if let Some(ref local_sink) = self.local_sink {
            local_sink.clear_file();
        }
        let _ = fs::remove_file(&self.metrics_file_path);
    }

    pub fn flush(&self) {
        if let Ok(sinks) = self.sinks.read() {
            for sink in sinks.iter() {
                sink.flush();
            }
        }
    }

    pub fn export_jsonl(&self) -> Result<TelemetryExportResult, String> {
        self.flush();
        let (entry_count, metrics) = self
            .state
            .lock()
            .map(|state| (state.logs.len(), collect_sorted_metrics(&state.metrics)))
            .map_err(|_| "telemetry state lock poisoned".to_owned())?;
        self.write_metrics_snapshot_file(&metrics)?;
        Ok(TelemetryExportResult {
            storage_dir: self.storage_dir.to_string_lossy().into_owned(),
            log_file_path: self.log_file_path.to_string_lossy().into_owned(),
            metrics_file_path: self.metrics_file_path.to_string_lossy().into_owned(),
            entry_count,
        })
    }

    fn build_metrics_snapshot_payload(
        &self,
        metrics: &[TelemetryMetricSummary],
    ) -> serde_json::Value {
        serde_json::json!({
            "generatedAtMs": now_ms(),
            "sessionStartedAtMs": self.session_started_at_ms,
            "totalLogs": self.total_logs.load(Ordering::Relaxed),
            "totalErrors": self.total_errors.load(Ordering::Relaxed),
            "totalWarnings": self.total_warnings.load(Ordering::Relaxed),
            "metrics": metrics,
        })
    }

    fn enqueue_metrics_snapshot_write(&self, metrics: &[TelemetryMetricSummary]) {
        if let Some(ref sink) = self.local_sink {
            let payload = self.build_metrics_snapshot_payload(metrics);
            sink.write_metrics_snapshot_async(
                self.storage_dir.clone(),
                self.metrics_file_path.clone(),
                payload,
            );
        }
    }

    fn write_metrics_snapshot_file(
        &self,
        metrics: &[TelemetryMetricSummary],
    ) -> Result<(), String> {
        fs::create_dir_all(&self.storage_dir)
            .map_err(|err| format!("failed to create telemetry directory: {err}"))?;
        let payload = self.build_metrics_snapshot_payload(metrics);
        let bytes = serde_json::to_vec_pretty(&payload)
            .map_err(|err| format!("failed to serialize metrics snapshot: {err}"))?;
        let tmp_path = self.storage_dir.join(format!(
            "metrics-snapshot.{}.{}.export.tmp",
            std::process::id(),
            now_ms()
        ));
        fs::write(&tmp_path, bytes)
            .map_err(|err| format!("failed to write metrics snapshot temp file: {err}"))?;
        fs::rename(&tmp_path, &self.metrics_file_path)
            .map_err(|err| format!("failed to persist metrics snapshot: {err}"))?;
        Ok(())
    }
}

fn collect_sorted_metrics(
    metrics: &HashMap<MetricKey, MetricBucket>,
) -> Vec<TelemetryMetricSummary> {
    let mut out: Vec<TelemetryMetricSummary> =
        metrics.iter().map(|(k, b)| b.to_summary(k)).collect();
    out.sort_by(|a, b| {
        b.p95_ms
            .total_cmp(&a.p95_ms)
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| a.key.cmp(&b.key))
    });
    out
}

fn sanitize_attributes(value: Value) -> Value {
    match value {
        Value::String(s) => Value::String(redact_sensitive_text(&s).0),
        Value::Array(arr) => Value::Array(arr.into_iter().map(sanitize_attributes).collect()),
        Value::Object(map) => {
            let sanitized: Map<String, Value> = map
                .into_iter()
                .map(|(k, v)| (k, sanitize_attributes(v)))
                .collect();
            Value::Object(sanitized)
        }
        other => other,
    }
}

/// Safely reads resident set size (RSS) in bytes on Linux without any `unsafe` code.
#[cfg(target_os = "linux")]
pub fn read_process_rss_bytes() -> Option<u64> {
    if let Ok(status) = fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                let kb = rest.split_whitespace().next()?.parse::<u64>().ok()?;
                return Some(kb.saturating_mul(1024));
            }
        }
    }
    let statm = fs::read_to_string("/proc/self/statm").ok()?;
    let resident_pages = statm.split_whitespace().nth(1)?.parse::<u64>().ok()?;
    Some(resident_pages.saturating_mul(4096))
}

#[cfg(not(target_os = "linux"))]
pub fn read_process_rss_bytes() -> Option<u64> {
    None
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// `tracing_subscriber::Layer` that forwards `tracing::Event`s into `TelemetryEngine`
/// with a thread-local re-entrancy guard.
pub struct TelemetryTracingLayer {
    engine: Arc<TelemetryEngine>,
}

impl TelemetryTracingLayer {
    pub fn new(engine: Arc<TelemetryEngine>) -> Self {
        Self { engine }
    }
}

struct JsonFieldVisitor {
    message: Option<String>,
    fields: Map<String, Value>,
}

impl JsonFieldVisitor {
    fn new() -> Self {
        Self {
            message: None,
            fields: Map::new(),
        }
    }
}

impl Visit for JsonFieldVisitor {
    fn record_f64(&mut self, field: &Field, value: f64) {
        if let Some(num) = serde_json::Number::from_f64(value) {
            self.fields
                .insert(field.name().to_owned(), Value::Number(num));
        }
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.fields
            .insert(field.name().to_owned(), Value::Number(value.into()));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.fields
            .insert(field.name().to_owned(), Value::Number(value.into()));
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.fields
            .insert(field.name().to_owned(), Value::Bool(value));
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = Some(value.to_owned());
        } else {
            self.fields
                .insert(field.name().to_owned(), Value::String(value.to_owned()));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let rendered = format!("{value:?}");
        if field.name() == "message" {
            self.message = Some(rendered);
        } else {
            self.fields
                .insert(field.name().to_owned(), Value::String(rendered));
        }
    }
}

fn map_tracing_level(level: &tracing::Level) -> TelemetryLevel {
    match *level {
        tracing::Level::TRACE => TelemetryLevel::Trace,
        tracing::Level::DEBUG => TelemetryLevel::Debug,
        tracing::Level::INFO => TelemetryLevel::Info,
        tracing::Level::WARN => TelemetryLevel::Warn,
        tracing::Level::ERROR => TelemetryLevel::Error,
    }
}

fn infer_domain_from_target(target: &str) -> TelemetryDomain {
    let lower = target.to_ascii_lowercase();
    if lower.contains("git") {
        TelemetryDomain::Git
    } else if lower.contains("pty") || lower.contains("terminal") {
        TelemetryDomain::Pty
    } else if lower.contains("agent") {
        TelemetryDomain::Agent
    } else if lower.contains("storage") || lower.contains("sqlite") || lower.contains("db") {
        TelemetryDomain::Db
    } else if lower.contains("ipc") || lower.contains("tauri") {
        TelemetryDomain::Ipc
    } else if lower.contains("rpc") {
        TelemetryDomain::Rpc
    } else {
        TelemetryDomain::Runtime
    }
}

impl<S> Layer<S> for TelemetryTracingLayer
where
    S: tracing::Subscriber,
{
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _ctx: tracing_subscriber::layer::Context<'_, S>,
    ) {
        let meta = event.metadata();
        if meta.target().starts_with("harpia_core::telemetry") {
            return;
        }
        let already_inside = IN_TELEMETRY_LAYER.with(|flag| {
            if flag.get() {
                true
            } else {
                flag.set(true);
                false
            }
        });
        if already_inside {
            return;
        }

        let mut visitor = JsonFieldVisitor::new();
        event.record(&mut visitor);
        let message = visitor.message.unwrap_or_else(|| meta.name().to_owned());
        visitor
            .fields
            .insert("target".to_owned(), Value::String(meta.target().to_owned()));

        let _ = self.engine.record(TelemetryIngestItem {
            timestamp_ms: Some(now_ms()),
            level: map_tracing_level(meta.level()),
            source: Some(TelemetrySource::Backend),
            domain: infer_domain_from_target(meta.target()),
            event: meta.target().to_owned(),
            message,
            duration_ms: None,
            status: None,
            trace_id: None,
            span_id: None,
            attributes: Some(Value::Object(visitor.fields)),
        });

        IN_TELEMETRY_LAYER.with(|flag| flag.set(false));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn temp_telemetry_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("harpia-telemetry-test-{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn jsonl_persistence_writes_entries_and_exports_metrics() {
        let dir = temp_telemetry_dir();
        let engine = TelemetryEngine::new(dir.clone());

        engine.record_duration(
            TelemetrySource::Backend,
            TelemetryDomain::Rpc,
            "workspace.list",
            12.5,
            true,
            "listed workspaces",
            serde_json::json!({ "count": 3 }),
        );
        engine.record_duration(
            TelemetrySource::Backend,
            TelemetryDomain::Git,
            "git.status",
            145.0,
            true,
            "slow git status",
            serde_json::json!({ "repo": "harpia" }),
        );

        let exported = engine.export_jsonl();
        assert!(exported.is_ok());
        let Ok(exported) = exported else {
            return;
        };
        assert_eq!(exported.entry_count, 2);

        let raw_jsonl = fs::read_to_string(engine.log_file_path());
        assert!(raw_jsonl.is_ok());
        let Ok(raw_jsonl) = raw_jsonl else {
            return;
        };
        let lines: Vec<&str> = raw_jsonl.lines().collect();
        assert_eq!(lines.len(), 2);

        let first: Result<TelemetryLogEntry, _> = serde_json::from_str(lines[0]);
        assert!(first.is_ok());
        if let Ok(entry) = first {
            assert_eq!(entry.event, "workspace.list");
            assert_eq!(entry.domain, TelemetryDomain::Rpc);
            assert_eq!(entry.level, TelemetryLevel::Info);
        }

        let second: Result<TelemetryLogEntry, _> = serde_json::from_str(lines[1]);
        assert!(second.is_ok());
        if let Ok(entry) = second {
            assert_eq!(entry.event, "git.status");
            assert_eq!(entry.level, TelemetryLevel::Warn);
        }

        assert!(engine.metrics_file_path().is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn percentile_calculation_is_accurate() {
        let dir = temp_telemetry_dir();
        let engine = TelemetryEngine::new(dir.clone());

        for i in 1..=100 {
            engine.record_duration(
                TelemetrySource::Backend,
                TelemetryDomain::Git,
                "git.diff",
                f64::from(i),
                i != 100,
                "diff",
                serde_json::json!({}),
            );
        }

        let snap = engine.snapshot(2, 4);
        assert_eq!(snap.metrics.len(), 1);
        let m = &snap.metrics[0];
        assert_eq!(m.count, 100);
        assert_eq!(m.error_count, 1);
        assert!((m.min_ms - 1.0).abs() < 1e-6);
        assert!((m.max_ms - 100.0).abs() < 1e-6);
        assert!((m.avg_ms - 50.5).abs() < 1e-6);
        assert!((m.p50_ms - 50.5).abs() < 0.5);
        assert!((m.p95_ms - 95.05).abs() < 0.5);
        assert!((m.p99_ms - 99.01).abs() < 0.5);
        assert_eq!(snap.process_stats.active_pty_count, 2);
        assert_eq!(snap.process_stats.active_workspace_count, 4);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn redacts_sensitive_secrets_in_messages_and_attributes() {
        let dir = temp_telemetry_dir();
        let engine = TelemetryEngine::new(dir.clone());

        let entry = engine.record(TelemetryIngestItem {
            timestamp_ms: None,
            level: TelemetryLevel::Error,
            source: Some(TelemetrySource::Backend),
            domain: TelemetryDomain::Runtime,
            event: "auth.failed".to_owned(),
            message: "Authorization: Bearer super_secret_token_1234567890 failed for https://user:pass@example.com/repo".to_owned(),
            duration_ms: None,
            status: Some("error".to_owned()),
            trace_id: None,
            span_id: None,
            attributes: Some(serde_json::json!({
                "apiKey": "sk-1234567890abcdefghijklmnop"
            })),
        });

        assert!(!entry.message.contains("super_secret_token_1234567890"));
        assert!(!entry.message.contains("user:pass"));
        assert!(entry.message.contains("[REDACTED]"));
        let attr_str = entry.attributes.to_string();
        assert!(!attr_str.contains("sk-1234567890abcdefghijklmnop"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ring_buffer_caps_at_configured_capacity() {
        let dir = temp_telemetry_dir();
        let engine = TelemetryEngine::with_capacity(dir.clone(), 5);

        for i in 0..12 {
            engine.record(TelemetryIngestItem {
                timestamp_ms: None,
                level: TelemetryLevel::Info,
                source: Some(TelemetrySource::Backend),
                domain: TelemetryDomain::System,
                event: format!("evt.{i}"),
                message: format!("message {i}"),
                duration_ms: None,
                status: None,
                trace_id: None,
                span_id: None,
                attributes: None,
            });
        }

        let res = engine.query(TelemetryQueryParams {
            limit: Some(100),
            ..Default::default()
        });
        assert_eq!(res.total_buffered, 5);
        assert_eq!(res.entries.len(), 5);
        assert_eq!(res.entries[0].event, "evt.7");
        assert_eq!(res.entries[4].event, "evt.11");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn query_filtering_and_clear_work_correctly() {
        let dir = temp_telemetry_dir();
        let engine = TelemetryEngine::new(dir.clone());

        let e1 = engine.record(TelemetryIngestItem {
            timestamp_ms: None,
            level: TelemetryLevel::Info,
            source: Some(TelemetrySource::Backend),
            domain: TelemetryDomain::Git,
            event: "git.status".to_owned(),
            message: "repo alpha clean".to_owned(),
            duration_ms: Some(15.0),
            status: Some("ok".to_owned()),
            trace_id: None,
            span_id: None,
            attributes: None,
        });
        let _e2 = engine.record(TelemetryIngestItem {
            timestamp_ms: None,
            level: TelemetryLevel::Error,
            source: Some(TelemetrySource::Frontend),
            domain: TelemetryDomain::Ui,
            event: "ui.crash".to_owned(),
            message: "render failure in terminal".to_owned(),
            duration_ms: None,
            status: Some("error".to_owned()),
            trace_id: None,
            span_id: None,
            attributes: None,
        });

        let fe_only = engine.query(TelemetryQueryParams {
            source: Some(TelemetrySource::Frontend),
            level: Some(TelemetryLevel::Warn),
            domain: Some(TelemetryDomain::Ui),
            search: Some("TERMINAL".to_owned()),
            limit: Some(10),
            since_id: Some(e1.id),
        });
        assert_eq!(fe_only.entries.len(), 1);
        assert_eq!(fe_only.entries[0].event, "ui.crash");

        engine.clear();
        engine.flush();
        let after_clear = engine.query(TelemetryQueryParams::default());
        assert_eq!(after_clear.total_buffered, 0);
        assert!(after_clear.entries.is_empty());
        let snap = engine.snapshot(0, 0);
        assert_eq!(snap.total_logs, 0);
        assert_eq!(snap.total_errors, 0);
        assert!(snap.metrics.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}
