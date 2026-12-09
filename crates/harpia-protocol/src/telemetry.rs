use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum TelemetryLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

impl TelemetryLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Trace => "trace",
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }

    pub fn severity_rank(self) -> u8 {
        match self {
            Self::Trace => 0,
            Self::Debug => 1,
            Self::Info => 2,
            Self::Warn => 3,
            Self::Error => 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum TelemetrySource {
    Backend,
    Frontend,
}

impl TelemetrySource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Backend => "backend",
            Self::Frontend => "frontend",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum TelemetryDomain {
    Ipc,
    Rpc,
    Git,
    Db,
    Pty,
    Agent,
    Runtime,
    Ui,
    Lazy,
    Perf,
    Error,
    System,
}

impl TelemetryDomain {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ipc => "ipc",
            Self::Rpc => "rpc",
            Self::Git => "git",
            Self::Db => "db",
            Self::Pty => "pty",
            Self::Agent => "agent",
            Self::Runtime => "runtime",
            Self::Ui => "ui",
            Self::Lazy => "lazy",
            Self::Perf => "perf",
            Self::Error => "error",
            Self::System => "system",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelemetryLogEntry {
    #[ts(type = "number")]
    pub id: u64,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
    pub level: TelemetryLevel,
    pub source: TelemetrySource,
    pub domain: TelemetryDomain,
    pub event: String,
    pub message: String,
    pub duration_ms: Option<f64>,
    pub status: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    #[ts(type = "Record<string, unknown>")]
    pub attributes: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelemetryMetricSummary {
    pub key: String,
    pub source: TelemetrySource,
    pub domain: TelemetryDomain,
    pub name: String,
    #[ts(type = "number")]
    pub count: u64,
    #[ts(type = "number")]
    pub error_count: u64,
    pub total_ms: f64,
    pub avg_ms: f64,
    pub min_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
    pub last_ms: f64,
    #[ts(type = "number")]
    pub last_timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelemetryIngestItem {
    #[ts(type = "number | null")]
    pub timestamp_ms: Option<u64>,
    pub level: TelemetryLevel,
    pub source: Option<TelemetrySource>,
    pub domain: TelemetryDomain,
    pub event: String,
    pub message: String,
    pub duration_ms: Option<f64>,
    pub status: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    #[ts(type = "Record<string, unknown> | null")]
    pub attributes: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelemetryQueryParams {
    pub source: Option<TelemetrySource>,
    pub level: Option<TelemetryLevel>,
    pub domain: Option<TelemetryDomain>,
    pub search: Option<String>,
    pub limit: Option<usize>,
    #[ts(type = "number | null")]
    pub since_id: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelemetryQueryResult {
    pub entries: Vec<TelemetryLogEntry>,
    pub total_buffered: usize,
    #[ts(type = "number")]
    pub next_cursor_id: u64,
    pub storage_dir: String,
    pub log_file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelemetryProcessStats {
    #[ts(type = "number | null")]
    pub rss_bytes: Option<u64>,
    pub active_pty_count: usize,
    pub active_workspace_count: usize,
    pub buffered_logs: usize,
    pub tracked_metric_keys: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TelemetrySnapshot {
    pub storage_dir: String,
    pub log_file_path: String,
    pub metrics_file_path: String,
    #[ts(type = "number")]
    pub session_started_at_ms: u64,
    #[ts(type = "number")]
    pub uptime_ms: u64,
    #[ts(type = "number")]
    pub total_logs: u64,
    #[ts(type = "number")]
    pub total_errors: u64,
    #[ts(type = "number")]
    pub total_warnings: u64,
    pub slow_operations: Vec<TelemetryLogEntry>,
    pub metrics: Vec<TelemetryMetricSummary>,
    pub recent_logs: Vec<TelemetryLogEntry>,
    pub process_stats: TelemetryProcessStats,
}
