use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DoctorCheckStatus {
    Ok,
    Warn,
    Fail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DoctorCheckItem {
    pub id: String,
    pub category: String,
    pub title: String,
    pub status: DoctorCheckStatus,
    pub detail: String,
    pub remediation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DoctorReport {
    #[ts(type = "number")]
    pub generated_at_ms: u64,
    pub channel: String,
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub healthy: bool,
    pub checks: Vec<DoctorCheckItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpanRecord {
    pub span_id: String,
    pub name: String,
    pub category: String,
    #[ts(type = "number")]
    pub started_at_ms: u64,
    #[ts(type = "number")]
    pub duration_ms: u64,
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RecordSpanParams {
    pub name: String,
    pub category: String,
    #[ts(type = "number")]
    pub duration_ms: u64,
    pub status: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiagnosticBundleResult {
    #[ts(type = "number")]
    pub generated_at_ms: u64,
    #[ts(type = "number")]
    pub redacted_field_count: u64,
    pub report: DoctorReport,
    pub recent_spans: Vec<SpanRecord>,
    pub summary_json: String,
}
