import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { EMAIL_PROVIDER_PRESETS, type EmailConfigureInput } from "@harpia/contracts";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as EmailService from "../../../email/EmailService.ts";
import { EmailToolkit } from "./tools.ts";

function makeMemorySecretStore() {
  const map = new Map<string, Uint8Array>();
  return Layer.succeed(ServerSecretStore.ServerSecretStore, {
    get: (name) => {
      const value = map.get(name);
      return Effect.succeed(value ? Option.some(value) : Option.none());
    },
    set: (name, value) =>
      Effect.sync(() => {
        map.set(name, value);
      }),
    create: (name, value) =>
      Effect.sync(() => {
        map.set(name, value);
      }),
    getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
    remove: (name) =>
      Effect.sync(() => {
        map.delete(name);
      }),
  });
}

const GMAIL_INPUT: EmailConfigureInput = {
  preset: "gmail",
  email: "dev@gmail.com",
  password: "app-password-secret",
  imapHost: EMAIL_PROVIDER_PRESETS.gmail.imapHost,
  imapPort: EMAIL_PROVIDER_PRESETS.gmail.imapPort,
  imapTls: EMAIL_PROVIDER_PRESETS.gmail.imapTls,
  smtpHost: EMAIL_PROVIDER_PRESETS.gmail.smtpHost,
  smtpPort: EMAIL_PROVIDER_PRESETS.gmail.smtpPort,
  smtpTls: EMAIL_PROVIDER_PRESETS.gmail.smtpTls,
  draftsFolder: EMAIL_PROVIDER_PRESETS.gmail.draftsFolder,
  sendMode: "draft_only",
};

describe("EmailToolkit", () => {
  it("exposes the 6 expected native email tools", () => {
    expect(Object.keys(EmailToolkit.tools)).toEqual([
      "email_get_account",
      "email_list_mailboxes",
      "email_search_messages",
      "email_read_message",
      "email_create_draft",
      "email_send_message",
    ]);
  });

  it.effect("enforces draft_only mode through EmailService", () =>
    Effect.gen(function* () {
      const secretLayer = makeMemorySecretStore();
      const transport: EmailService.EmailTransport = {
        testConnection: async () => ({
          ok: true,
          imapOk: true,
          smtpOk: true,
          detectedDraftsFolder: "[Gmail]/Drafts",
          mailboxCount: 4,
          error: null,
        }),
        listMailboxes: async () => [],
        searchMessages: async () => [],
        readMessage: async () => ({
          uid: 1,
          mailbox: "INBOX",
          messageId: null,
          inReplyTo: null,
          references: [],
          subject: "S",
          from: "a@b.com",
          to: ["dev@gmail.com"],
          cc: [],
          date: null,
          seen: true,
          body: "hello",
          truncated: false,
          attachments: [],
          untrustedContentNotice: "untrusted",
        }),
        createDraft: async () => ({ mailbox: "[Gmail]/Drafts", uid: 5, messageId: "<d@g>" }),
        sendEmail: async () => ({ messageId: "<s@g>", accepted: ["a@b.com"], rejected: [] }),
      };
      const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(secretLayer));

      const err = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        yield* email.configure(GMAIL_INPUT);
        return yield* Effect.flip(
          email.sendEmail({ to: ["a@b.com"], subject: "Test", body: "Hello" }),
        );
      }).pipe(Effect.provide(layer));

      expect(err._tag).toBe("EmailSendDisabledError");
    }),
  );
});
