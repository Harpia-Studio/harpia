import { OrchestratorMcpFailure } from "@harpia/contracts";
import * as Effect from "effect/Effect";

import * as EmailService from "../../../email/EmailService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { EmailToolkit } from "./tools.ts";

function toEmailFailure(cause: EmailService.EmailServiceError): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({
    code:
      cause._tag === "EmailValidationError"
        ? "invalid_request"
        : cause._tag === "EmailSendDisabledError"
          ? "capability_denied"
          : "orchestration_error",
    message: cause.message,
  });
}

const handlers = {
  email_get_account: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const email = yield* EmailService.EmailService;
      const snapshot = yield* email.status().pipe(Effect.mapError(toEmailFailure));
      return {
        connected: snapshot.connected,
        defaultAccountId: snapshot.defaultAccountId,
        accounts: snapshot.accounts.map((acc) => ({
          id: acc.id,
          label: acc.label,
          isDefault: acc.isDefault,
          status: acc.status,
          preset: acc.preset,
          email: acc.email,
          displayName: acc.displayName,
          draftsFolder: acc.draftsFolder,
          sendMode: acc.sendMode,
        })),
      };
    }),
  ),

  email_list_mailboxes: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const email = yield* EmailService.EmailService;
      const mailboxes = yield* email
        .listMailboxes(input.account !== undefined ? { account: input.account } : undefined)
        .pipe(Effect.mapError(toEmailFailure));
      return { mailboxes: [...mailboxes] };
    }),
  ),

  email_search_messages: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const email = yield* EmailService.EmailService;
      const messages = yield* email
        .searchMessages({
          ...(input.account !== undefined ? { account: input.account } : {}),
          ...(input.mailbox !== undefined ? { mailbox: input.mailbox } : {}),
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.from !== undefined ? { from: input.from } : {}),
          ...(input.to !== undefined ? { to: input.to } : {}),
          ...(input.subject !== undefined ? { subject: input.subject } : {}),
          ...(input.unreadOnly !== undefined ? { unreadOnly: input.unreadOnly } : {}),
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.before !== undefined ? { before: input.before } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError(toEmailFailure));
      return { messages: [...messages] };
    }),
  ),

  email_read_message: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const email = yield* EmailService.EmailService;
      return yield* email
        .readMessage({
          ...(input.account !== undefined ? { account: input.account } : {}),
          uid: input.uid,
          ...(input.mailbox !== undefined ? { mailbox: input.mailbox } : {}),
          ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
        })
        .pipe(Effect.mapError(toEmailFailure));
    }),
  ),

  email_create_draft: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const email = yield* EmailService.EmailService;
      return yield* email
        .createDraft({
          ...(input.account !== undefined ? { account: input.account } : {}),
          to: [...input.to],
          ...(input.cc !== undefined ? { cc: [...input.cc] } : {}),
          ...(input.bcc !== undefined ? { bcc: [...input.bcc] } : {}),
          subject: input.subject,
          body: input.body,
          ...(input.inReplyTo !== undefined ? { inReplyTo: input.inReplyTo } : {}),
          ...(input.references !== undefined ? { references: [...input.references] } : {}),
        })
        .pipe(Effect.mapError(toEmailFailure));
    }),
  ),

  email_send_message: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const email = yield* EmailService.EmailService;
      return yield* email
        .sendEmail({
          ...(input.account !== undefined ? { account: input.account } : {}),
          to: [...input.to],
          ...(input.cc !== undefined ? { cc: [...input.cc] } : {}),
          ...(input.bcc !== undefined ? { bcc: [...input.bcc] } : {}),
          subject: input.subject,
          body: input.body,
          ...(input.inReplyTo !== undefined ? { inReplyTo: input.inReplyTo } : {}),
          ...(input.references !== undefined ? { references: [...input.references] } : {}),
        })
        .pipe(Effect.mapError(toEmailFailure));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof EmailToolkit.tools>;

export const layer = McpToolAccess.toLayer(EmailToolkit, handlers);
