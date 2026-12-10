use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum StudioPlaybookId {
    UiDesign,
    UiExplore,
    UiMotion,
    UiQa,
    UiReview,
    UiShow,
    DbDiagram,
}

impl StudioPlaybookId {
    pub fn as_slug(self) -> &'static str {
        match self {
            Self::UiDesign => "ui-design",
            Self::UiExplore => "ui-explore",
            Self::UiMotion => "ui-motion",
            Self::UiQa => "ui-qa",
            Self::UiReview => "ui-review",
            Self::UiShow => "ui-show",
            Self::DbDiagram => "db-diagram",
        }
    }

    pub fn parse_slug(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ui-design" | "design" => Some(Self::UiDesign),
            "ui-explore" | "explore" => Some(Self::UiExplore),
            "ui-motion" | "motion" => Some(Self::UiMotion),
            "ui-qa" | "qa" => Some(Self::UiQa),
            "ui-review" | "review" => Some(Self::UiReview),
            "ui-show" | "show" => Some(Self::UiShow),
            "db-diagram" | "db" | "erd" | "database" | "database-diagram" => Some(Self::DbDiagram),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StudioPlaybookSummary {
    pub id: StudioPlaybookId,
    pub slug: String,
    pub title: String,
    pub category: String,
    pub summary: String,
    pub cli_command: String,
    pub mcp_tools: Vec<String>,
    pub modes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StudioPlaybookDetail {
    pub summary: StudioPlaybookSummary,
    pub workflow_markdown: String,
    pub rules: Vec<String>,
    pub checklist: Vec<String>,
    pub quick_examples: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GetStudioPlaybookParams {
    pub id: StudioPlaybookId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum UiLintSeverity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiLintParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub git_diff: bool,
    #[serde(default)]
    pub radius_scale: Vec<u32>,
    #[serde(default)]
    pub fail_on: Option<UiLintSeverity>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiLintFinding {
    pub file: String,
    pub line: u32,
    pub severity: UiLintSeverity,
    pub rule: String,
    pub message: String,
    pub suggestion: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiLintReport {
    pub files_scanned: u32,
    pub error_count: u32,
    pub warning_count: u32,
    pub info_count: u32,
    pub passed: bool,
    pub findings: Vec<UiLintFinding>,
    pub summary_markdown: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiWiringFileEntry {
    pub file: String,
    pub buttons: u32,
    pub links: u32,
    pub inputs: u32,
    pub click_handlers: u32,
    pub submit_handlers: u32,
    pub test_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiWiringSnapshotParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiWiringSnapshot {
    #[ts(type = "number")]
    pub captured_at_ms: u64,
    pub files: Vec<UiWiringFileEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiWiringCompareParams {
    pub baseline: UiWiringSnapshot,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiWiringCompareReport {
    pub passed: bool,
    pub regressions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiExploreVariantInput {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub html: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiExploreBuildParams {
    pub title: String,
    pub variants: Vec<UiExploreVariantInput>,
    #[serde(default)]
    pub default_variant: Option<u32>,
    #[serde(default)]
    pub out_path: Option<String>,
    #[serde(default)]
    pub share_topic_id: Option<String>,
    #[serde(default)]
    pub ask_decision: bool,
    #[serde(default)]
    pub decision_question: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiShowBuildParams {
    pub title: String,
    pub template_html: String,
    #[serde(default)]
    pub data_json: Option<String>,
    #[serde(default)]
    pub repo_path: Option<String>,
    #[serde(default)]
    pub out_path: Option<String>,
    #[serde(default)]
    pub share_topic_id: Option<String>,
    #[serde(default)]
    pub ask_decision: bool,
    #[serde(default)]
    pub decision_question: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StudioArtifactResult {
    pub title: String,
    pub kind: String,
    pub html: String,
    #[serde(default)]
    pub out_path: Option<String>,
    pub size_bytes: u32,
    pub variant_count: u32,
    pub extracted_icons: Vec<String>,
    #[serde(default)]
    pub shared_message_id: Option<String>,
    #[serde(default)]
    pub shared_decision_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiBreakFixturesResult {
    pub names: Vec<String>,
    pub emails: Vec<String>,
    pub compound_words: Vec<String>,
    pub zwj_emojis: Vec<String>,
    pub rtl_samples: Vec<String>,
    pub numeric_edges: Vec<String>,
    pub aspect_ratio_cases: Vec<String>,
    pub checklist: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum DbSourceFormat {
    Auto,
    Sql,
    Prisma,
    Typeorm,
    Drizzle,
    Json,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbColumnSpec {
    pub name: String,
    pub data_type: String,
    #[serde(default)]
    pub nullable: bool,
    #[serde(default)]
    pub primary_key: bool,
    #[serde(default)]
    pub unique: bool,
    #[serde(default)]
    pub default_value: Option<String>,
    #[serde(default)]
    pub references: Option<String>,
    #[serde(default)]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbForeignKeySpec {
    #[serde(default)]
    pub name: Option<String>,
    pub from_column: String,
    pub to_table: String,
    pub to_column: String,
    #[serde(default)]
    pub on_delete: Option<String>,
    #[serde(default)]
    pub cardinality: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbIndexSpec {
    pub name: String,
    pub columns: Vec<String>,
    #[serde(default)]
    pub unique: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbTableSpec {
    pub name: String,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub source_file: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub columns: Vec<DbColumnSpec>,
    #[serde(default)]
    pub foreign_keys: Vec<DbForeignKeySpec>,
    #[serde(default)]
    pub indexes: Vec<DbIndexSpec>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbSchemaSpec {
    pub name: String,
    #[serde(default)]
    pub dialect: String,
    #[serde(default)]
    pub source_format: String,
    #[serde(default)]
    pub tables: Vec<DbTableSpec>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum DbChangeKind {
    Added,
    Removed,
    Modified,
    Unchanged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbColumnDiff {
    pub column_name: String,
    pub change: DbChangeKind,
    #[serde(default)]
    pub before: Option<DbColumnSpec>,
    #[serde(default)]
    pub after: Option<DbColumnSpec>,
    #[serde(default)]
    pub details: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbTableDiff {
    pub table_name: String,
    pub change: DbChangeKind,
    #[serde(default)]
    pub column_diffs: Vec<DbColumnDiff>,
    #[serde(default)]
    pub added_foreign_keys: Vec<DbForeignKeySpec>,
    #[serde(default)]
    pub removed_foreign_keys: Vec<DbForeignKeySpec>,
    #[serde(default)]
    pub added_indexes: Vec<DbIndexSpec>,
    #[serde(default)]
    pub removed_indexes: Vec<DbIndexSpec>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum DbRiskSeverity {
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbMigrationRisk {
    pub severity: DbRiskSeverity,
    pub table: String,
    #[serde(default)]
    pub column: Option<String>,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbSchemaDiff {
    pub before_name: String,
    pub after_name: String,
    pub added_tables: u32,
    pub removed_tables: u32,
    pub modified_tables: u32,
    pub unchanged_tables: u32,
    pub table_diffs: Vec<DbTableDiff>,
    pub risks: Vec<DbMigrationRisk>,
    pub migration_sql_preview: String,
    pub summary_markdown: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbIntrospectParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub git_ref: Option<String>,
    #[serde(default)]
    pub format: Option<DbSourceFormat>,
    #[serde(default)]
    pub max_files: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbDiffParams {
    pub before: DbSchemaSpec,
    pub after: DbSchemaSpec,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbDiagramRenderParams {
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub schema: Option<DbSchemaSpec>,
    #[serde(default)]
    pub before_schema: Option<DbSchemaSpec>,
    #[serde(default)]
    pub after_schema: Option<DbSchemaSpec>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub before_git_ref: Option<String>,
    #[serde(default)]
    pub out_path: Option<String>,
    #[serde(default)]
    pub share_topic_id: Option<String>,
    #[serde(default)]
    pub ask_decision: bool,
    #[serde(default)]
    pub decision_question: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbDiagramResult {
    pub title: String,
    pub mode: String,
    pub table_count: u32,
    pub relation_count: u32,
    pub schema: DbSchemaSpec,
    #[serde(default)]
    pub before_schema: Option<DbSchemaSpec>,
    #[serde(default)]
    pub diff: Option<DbSchemaDiff>,
    pub html: String,
    #[serde(default)]
    pub out_path: Option<String>,
    #[serde(default)]
    pub shared_message_id: Option<String>,
    #[serde(default)]
    pub shared_decision_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StudioSyncResult {
    pub installed_root: String,
    pub synced_skills: Vec<String>,
    pub agent_targets: Vec<String>,
}
