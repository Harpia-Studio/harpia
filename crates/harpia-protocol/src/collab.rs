use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamMemberRecord {
    pub id: String,
    pub name: String,
    pub handle: String,
    pub role: Option<String>,
    pub email: Option<String>,
    pub avatar_color: String,
    pub is_self: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpsertTeamMemberParams {
    pub id: Option<String>,
    pub name: String,
    pub handle: Option<String>,
    pub role: Option<String>,
    pub email: Option<String>,
    pub avatar_color: Option<String>,
    pub is_self: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DeleteTeamMemberParams {
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CollabTopicStatus {
    Open,
    WaitingDecision,
    Resolved,
    Archived,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabTopicRecord {
    pub id: String,
    pub workspace_id: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub status: CollabTopicStatus,
    pub member_ids: Vec<String>,
    pub linked_session_id: Option<String>,
    pub auto_resume_agent: bool,
    pub unread_count: u32,
    pub pending_decision_count: u32,
    pub last_message_preview: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListCollabTopicsParams {
    pub workspace_id: Option<String>,
    pub include_archived: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateCollabTopicParams {
    pub workspace_id: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub member_ids: Option<Vec<String>>,
    pub linked_session_id: Option<String>,
    pub auto_resume_agent: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateCollabTopicParams {
    pub id: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<CollabTopicStatus>,
    pub member_ids: Option<Vec<String>>,
    pub linked_session_id: Option<Option<String>>,
    pub auto_resume_agent: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabTopicIdParams {
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CollabAttachmentKind {
    HtmlArtifact,
    MarkdownArtifact,
    Image,
    Video,
    Link,
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabAttachment {
    pub id: String,
    pub kind: CollabAttachmentKind,
    pub title: String,
    pub mime_type: Option<String>,
    pub url: Option<String>,
    pub artifact_id: Option<String>,
    pub content: Option<String>,
    pub source_path: Option<String>,
    #[ts(type = "number | null")]
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabAttachmentInput {
    pub kind: CollabAttachmentKind,
    pub title: String,
    pub mime_type: Option<String>,
    pub url: Option<String>,
    pub artifact_id: Option<String>,
    pub content: Option<String>,
    pub source_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabDecisionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub variant_index: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabDecisionOptionInput {
    pub id: Option<String>,
    pub label: String,
    pub description: Option<String>,
    pub variant_index: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CollabDecisionStatus {
    Pending,
    Answered,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CollabDecisionVerdict {
    Approve,
    Revise,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CollabAnnotationKind {
    Region,
    Pin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CollabAnnotationStatus {
    Open,
    Resolved,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabAnnotationRecord {
    pub id: String,
    pub topic_id: String,
    pub message_id: String,
    pub attachment_id: String,
    pub number: u32,
    pub kind: CollabAnnotationKind,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub variant_index: Option<u32>,
    pub variant_label: Option<String>,
    pub viewport_preset: Option<String>,
    pub dom_selector: Option<String>,
    pub element_text: Option<String>,
    pub comment: String,
    pub author_member_id: Option<String>,
    pub author_name: String,
    pub status: CollabAnnotationStatus,
    pub resolved_by_name: Option<String>,
    #[ts(type = "number | null")]
    pub resolved_at_ms: Option<u64>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListCollabAnnotationsParams {
    pub topic_id: String,
    pub message_id: Option<String>,
    pub attachment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateCollabAnnotationParams {
    pub topic_id: String,
    pub message_id: String,
    pub attachment_id: String,
    pub kind: CollabAnnotationKind,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub variant_index: Option<u32>,
    pub variant_label: Option<String>,
    pub viewport_preset: Option<String>,
    pub dom_selector: Option<String>,
    pub element_text: Option<String>,
    pub comment: String,
    pub author_member_id: Option<String>,
    pub author_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateCollabAnnotationParams {
    pub id: String,
    pub comment: Option<String>,
    pub status: Option<CollabAnnotationStatus>,
    pub resolved_by_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DeleteCollabAnnotationParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabFeedbackBundleParams {
    pub topic_id: String,
    pub message_id: Option<String>,
    pub include_resolved: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabFeedbackBundle {
    pub topic: CollabTopicRecord,
    pub latest_decision: Option<CollabDecisionRecord>,
    pub annotations: Vec<CollabAnnotationRecord>,
    pub open_annotation_count: u32,
    pub markdown_brief: String,
    #[ts(type = "number")]
    pub generated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabDecisionRequestInput {
    pub question: String,
    pub options: Vec<CollabDecisionOptionInput>,
    pub allow_custom_answer: Option<bool>,
    pub assigned_member_ids: Option<Vec<String>>,
    pub linked_session_id: Option<String>,
    pub auto_resume_agent: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabDecisionRecord {
    pub id: String,
    pub topic_id: String,
    pub message_id: String,
    pub question: String,
    pub options: Vec<CollabDecisionOption>,
    pub allow_custom_answer: bool,
    pub assigned_member_ids: Vec<String>,
    pub linked_session_id: Option<String>,
    pub auto_resume_agent: bool,
    pub status: CollabDecisionStatus,
    #[serde(default)]
    pub verdict: Option<CollabDecisionVerdict>,
    pub selected_option_id: Option<String>,
    pub selected_option_label: Option<String>,
    pub custom_answer: Option<String>,
    pub comment: Option<String>,
    pub answered_by_member_id: Option<String>,
    pub answered_by_name: Option<String>,
    #[ts(type = "number | null")]
    pub answered_at_ms: Option<u64>,
    pub agent_resumed: bool,
    #[ts(type = "number | null")]
    pub agent_resumed_at_ms: Option<u64>,
    pub share_token: String,
    #[serde(default)]
    pub pq_signature_verified: bool,
    #[serde(default)]
    pub pq_signer_fingerprint: Option<String>,
    #[serde(default)]
    pub pq_signature_json: Option<String>,
    #[serde(default)]
    pub pq_signer_public_key_json: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CollabSenderKind {
    Human,
    Agent,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabMessageRecord {
    pub id: String,
    pub topic_id: String,
    pub sender_kind: CollabSenderKind,
    pub sender_member_id: Option<String>,
    pub sender_name: String,
    pub source_session_id: Option<String>,
    pub body: String,
    pub attachments: Vec<CollabAttachment>,
    pub decision: Option<CollabDecisionRecord>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListCollabMessagesParams {
    pub topic_id: String,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SendCollabMessageParams {
    pub topic_id: String,
    pub sender_kind: Option<CollabSenderKind>,
    pub sender_member_id: Option<String>,
    pub sender_name: Option<String>,
    pub source_session_id: Option<String>,
    pub body: String,
    pub attachments: Option<Vec<CollabAttachmentInput>>,
    pub decision: Option<CollabDecisionRequestInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AnswerCollabDecisionParams {
    pub decision_id: Option<String>,
    pub share_token: Option<String>,
    pub selected_option_id: Option<String>,
    pub custom_answer: Option<String>,
    pub comment: Option<String>,
    #[serde(default)]
    pub verdict: Option<CollabDecisionVerdict>,
    pub answered_by_member_id: Option<String>,
    pub answered_by_name: Option<String>,
    #[serde(default)]
    pub pq_signature_json: Option<String>,
    #[serde(default)]
    pub pq_signer_public_key_json: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CancelCollabDecisionParams {
    pub decision_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListCollabDecisionsParams {
    pub topic_id: Option<String>,
    pub pending_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MarkDecisionResumedParams {
    pub decision_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabDecisionAnsweredEvent {
    pub topic_id: String,
    pub topic_title: String,
    pub decision_id: String,
    pub question: String,
    #[serde(default)]
    pub verdict: Option<CollabDecisionVerdict>,
    pub selected_option_id: Option<String>,
    pub selected_option_label: Option<String>,
    pub custom_answer: Option<String>,
    pub comment: Option<String>,
    pub answered_by_member_id: Option<String>,
    pub answered_by_name: String,
    pub linked_session_id: Option<String>,
    pub auto_resume_agent: bool,
    pub resume_prompt: String,
    #[serde(default)]
    pub annotations: Vec<CollabAnnotationRecord>,
    #[serde(default)]
    pub pq_signature_verified: bool,
    #[serde(default)]
    pub pq_signer_fingerprint: Option<String>,
    #[serde(default)]
    pub pq_signature_json: Option<String>,
    #[serde(default)]
    pub pq_signer_public_key_json: Option<String>,
    #[ts(type = "number")]
    pub answered_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CollabReviewContext {
    pub topic: CollabTopicRecord,
    pub message: CollabMessageRecord,
    pub decision: CollabDecisionRecord,
    pub members: Vec<TeamMemberRecord>,
    #[serde(default)]
    pub annotations: Vec<CollabAnnotationRecord>,
}
