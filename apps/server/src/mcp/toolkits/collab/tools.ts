import { CollabThreadDetail, CollabThreadSummary, OrchestratorMcpFailure } from "@harpia/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as CollabClientService from "../../../collab/CollabClientService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const HARPIA_COLLAB_LIST_THREADS_TOOL = "harpia_collab_list_threads" as const;
const HARPIA_COLLAB_PUBLISH_TOOL = "harpia_collab_publish" as const;
const HARPIA_COLLAB_GET_FEEDBACK_TOOL = "harpia_collab_get_feedback" as const;

const CollabListThreadsTool = Tool.make(HARPIA_COLLAB_LIST_THREADS_TOOL, {
  description:
    "List Post-Quantum encrypted Harpia Collab threads you belong to (with revision counts and open spatial pin counts).",
  success: Schema.Struct({
    threads: Schema.Array(CollabThreadSummary),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    CollabClientService.CollabClientService,
  ],
})
  .annotate(Tool.Title, "List Collab Threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CollabPublishTool = Tool.make(HARPIA_COLLAB_PUBLISH_TOOL, {
  description:
    "Publish a Studio UI or Database Diagram artifact (by manifestAttachmentId) as a new E2E-encrypted revision in a Harpia Collab thread for teammate review.",
  parameters: Schema.Struct({
    threadId: Schema.String.annotate({
      description: "Collab thread ID (from harpia_collab_list_threads).",
    }),
    domain: Schema.Literals(["ui", "db"]),
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    manifestAttachmentId: Schema.String.annotate({
      description: "manifestAttachmentId returned by studio_ui_render or studio_db_diagram.",
    }),
    note: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    revisionId: Schema.String,
    revisionNumber: Schema.Int,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CollabClientService.CollabClientService,
  ],
})
  .annotate(Tool.Title, "Publish Studio Revision to Collab")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CollabGetFeedbackTool = Tool.make(HARPIA_COLLAB_GET_FEEDBACK_TOOL, {
  description:
    "Read all decrypted teammate feedback (spatial pins, coordinates/tables, ticket replies, messages, and Approve/Changes Requested verdicts) from a Harpia Collab thread so you can address it in the next revision.",
  parameters: Schema.Struct({
    threadId: Schema.String,
  }),
  success: CollabThreadDetail,
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    CollabClientService.CollabClientService,
  ],
})
  .annotate(Tool.Title, "Read Collab Feedback & Spatial Pins")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CollabToolkit = Toolkit.make(
  CollabListThreadsTool,
  CollabPublishTool,
  CollabGetFeedbackTool,
);
