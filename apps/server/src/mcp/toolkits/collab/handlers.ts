import { OrchestratorMcpFailure } from "@harpia/contracts";
import * as Effect from "effect/Effect";

import * as CollabClientService from "../../../collab/CollabClientService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CollabToolkit } from "./tools.ts";

function toCollabFailure(cause: unknown): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: cause instanceof Error ? cause.message : String(cause),
  });
}

const handlers = {
  harpia_collab_list_threads: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const collab = yield* CollabClientService.CollabClientService;
      const threads = yield* collab.listThreads().pipe(Effect.mapError(toCollabFailure));
      return { threads: [...threads] };
    }),
  ),
  harpia_collab_publish: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const collab = yield* CollabClientService.CollabClientService;
      const revision = yield* collab
        .publishRevision({
          threadId: input.threadId,
          domain: input.domain,
          title: input.title,
          manifestAttachmentId: input.manifestAttachmentId,
          ...(input.note !== undefined ? { note: input.note } : {}),
        })
        .pipe(Effect.mapError(toCollabFailure));
      return {
        revisionId: revision.revisionId,
        revisionNumber: revision.revisionNumber,
        message: `Published E2E-encrypted revision r${revision.revisionNumber} to Collab thread ${input.threadId}.`,
      };
    }),
  ),
  harpia_collab_get_feedback: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const collab = yield* CollabClientService.CollabClientService;
      const detail = yield* collab.getThread(input.threadId).pipe(Effect.mapError(toCollabFailure));
      return {
        ...detail,
        revisions: detail.revisions.map(({ uiVariantHtmlById: _omit, ...rev }) => rev),
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof CollabToolkit.tools>;

export const layer = McpToolAccess.toLayer(CollabToolkit, handlers);
