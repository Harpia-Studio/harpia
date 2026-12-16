import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { EMAIL_PROVIDER_PRESETS, type EmailConfigureInput } from "@harpia/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as EmailService from "./EmailService.ts";

function makeMemorySecretStore() {
  const map = new Map<string, Uint8Array>();
  const layer = Layer.succeed(ServerSecretStore.ServerSecretStore, {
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
  return { map, layer };
}

function makeFakeTransport(overrides: Partial<EmailService.EmailTransport> = {}) {
  const calls = {
    sent: [] as Array<EmailService.EmailComposeInput>,
    drafts: [] as Array<EmailService.EmailComposeInput>,
  };
  const transport: EmailService.EmailTransport = {
    testConnection: async () => ({
      ok: true,
      imapOk: true,
      smtpOk: true,
      detectedDraftsFolder: "[Gmail]/Rascunhos",
      mailboxCount: 7,
      error: null,
    }),
    listMailboxes: async () => [
      { path: "INBOX", name: "INBOX", specialUse: "\\Inbox", messages: 12, unseen: 2 },
      {
        path: "[Gmail]/Rascunhos",
        name: "Rascunhos",
        specialUse: "\\Drafts",
        messages: 1,
        unseen: 0,
      },
    ],
    searchMessages: async () => [],
    readMessage: async () => ({
      uid: 42,
      mailbox: "INBOX",
      messageId: "<42@example.com>",
      inReplyTo: null,
      references: [],
      subject: "Hello",
      from: "alice@example.com",
      to: ["dev@gmail.com"],
      cc: [],
      date: "2026-12-16T05:00:00.000Z",
      seen: true,
      body: "Body text",
      truncated: false,
      attachments: [],
      untrustedContentNotice: "untrusted",
    }),
    createDraft: async (_account, input) => {
      calls.drafts.push(input);
      return { mailbox: "[Gmail]/Rascunhos", uid: 99, messageId: "<draft@gmail.com>" };
    },
    sendEmail: async (_account, input) => {
      calls.sent.push(input);
      return {
        messageId: "<sent@gmail.com>",
        accepted: [...input.to],
        rejected: [],
      };
    },
    ...overrides,
  };
  return { transport, calls };
}

const GMAIL_INPUT: EmailConfigureInput = {
  preset: "gmail",
  email: "dev@gmail.com",
  password: "abcd efgh ijkl mnop",
  imapHost: EMAIL_PROVIDER_PRESETS.gmail.imapHost,
  imapPort: EMAIL_PROVIDER_PRESETS.gmail.imapPort,
  imapTls: EMAIL_PROVIDER_PRESETS.gmail.imapTls,
  smtpHost: EMAIL_PROVIDER_PRESETS.gmail.smtpHost,
  smtpPort: EMAIL_PROVIDER_PRESETS.gmail.smtpPort,
  smtpTls: EMAIL_PROVIDER_PRESETS.gmail.smtpTls,
  draftsFolder: EMAIL_PROVIDER_PRESETS.gmail.draftsFolder,
  sendMode: "draft_only",
};

describe("EmailService", () => {
  it.effect(
    "stores credentials in ServerSecretStore, auto-detects localized Drafts, and hides password in status",
    () =>
      Effect.gen(function* () {
        const store = makeMemorySecretStore();
        const { transport } = makeFakeTransport();
        const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

        const result = yield* Effect.gen(function* () {
          const email = yield* EmailService.EmailService;
          const before = yield* email.status();
          const configured = yield* email.configure(GMAIL_INPUT);
          const after = yield* email.status();
          return { before, configured, after };
        }).pipe(Effect.provide(layer));

        expect(result.before.connected).toBe(false);
        expect(result.configured.connected).toBe(true);
        expect(result.configured.draftsFolder).toBe("[Gmail]/Rascunhos");
        expect(result.after.sendMode).toBe("draft_only");
        expect(JSON.stringify(result.after)).not.toContain("abcd efgh ijkl mnop");
        expect(store.map.has(EmailService.EMAIL_SECRET_KEY)).toBe(true);
      }),
  );

  it.effect("blocks sendEmail in draft_only mode and permits it in allow_send mode", () =>
    Effect.gen(function* () {
      const store = makeMemorySecretStore();
      const { transport, calls } = makeFakeTransport();
      const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

      const exitDraftOnly = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        yield* email.configure(GMAIL_INPUT);
        yield* email.createDraft({
          to: ["recipient@example.com"],
          subject: "Draft subject",
          body: "Draft body",
        });
        return yield* Effect.flip(
          email.sendEmail({
            to: ["recipient@example.com"],
            subject: "Send subject",
            body: "Send body",
          }),
        );
      }).pipe(Effect.provide(layer));

      expect(exitDraftOnly._tag).toBe("EmailSendDisabledError");
      expect(calls.drafts).toHaveLength(1);
      expect(calls.sent).toHaveLength(0);

      const sent = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        yield* email.configure({ ...GMAIL_INPUT, password: "", sendMode: "allow_send" });
        return yield* email.sendEmail({
          to: ["recipient@example.com"],
          subject: "Send subject",
          body: "Send body",
        });
      }).pipe(Effect.provide(layer));

      expect(sent.accepted).toEqual(["recipient@example.com"]);
      expect(calls.sent).toHaveLength(1);
    }),
  );

  it.effect(
    "rejects header CRLF injection, blocked metadata hosts, and plaintext on non-custom presets",
    () =>
      Effect.gen(function* () {
        const store = makeMemorySecretStore();
        const { transport } = makeFakeTransport();
        const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

        const errors = yield* Effect.gen(function* () {
          const email = yield* EmailService.EmailService;
          const metadataErr = yield* Effect.flip(
            email.configure({ ...GMAIL_INPUT, imapHost: "169.254.169.254" }),
          );
          const plaintextErr = yield* Effect.flip(
            email.configure({ ...GMAIL_INPUT, smtpTls: "none" }),
          );
          yield* email.configure({ ...GMAIL_INPUT, sendMode: "allow_send" });
          const crlfErr = yield* Effect.flip(
            email.createDraft({
              to: ["recipient@example.com"],
              subject: "Bad\r\nBcc: attacker@evil.com",
              body: "hi",
            }),
          );
          return { metadataErr, plaintextErr, crlfErr };
        }).pipe(Effect.provide(layer));

        expect(errors.metadataErr._tag).toBe("EmailValidationError");
        expect(errors.plaintextErr._tag).toBe("EmailValidationError");
        expect(errors.crlfErr._tag).toBe("EmailValidationError");
      }),
  );

  it.effect("redacts password from transport error messages", () =>
    Effect.gen(function* () {
      const store = makeMemorySecretStore();
      const { transport } = makeFakeTransport({
        testConnection: async () => {
          throw new Error("AUTH failed for secret abcd efgh ijkl mnop");
        },
      });
      const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

      const err = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        return yield* Effect.flip(email.configure(GMAIL_INPUT));
      }).pipe(Effect.provide(layer));

      expect(err.message).not.toContain("abcd efgh ijkl mnop");
      expect(err.message).toContain("[REDACTED]");
    }),
  );

  it.effect("refuses to reuse stored password when hosts, username, or TLS security change", () =>
    Effect.gen(function* () {
      const store = makeMemorySecretStore();
      const { transport } = makeFakeTransport();
      const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

      const errors = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        yield* email.configure(GMAIL_INPUT);

        const hostChanged = yield* Effect.flip(
          email.test({
            config: { ...GMAIL_INPUT, password: "", imapHost: "evil.example.com" },
          }),
        );
        const usernameChanged = yield* Effect.flip(
          email.configure({
            ...GMAIL_INPUT,
            password: "",
            username: "other@gmail.com",
          }),
        );
        const tlsDowngraded = yield* Effect.flip(
          email.configure({
            ...GMAIL_INPUT,
            preset: "custom",
            password: "",
            smtpTls: "none",
          }),
        );
        return { hostChanged, usernameChanged, tlsDowngraded };
      }).pipe(Effect.provide(layer));

      expect(errors.hostChanged._tag).toBe("EmailValidationError");
      expect(errors.usernameChanged._tag).toBe("EmailValidationError");
      expect(errors.tlsDowngraded._tag).toBe("EmailValidationError");
    }),
  );

  it("blocks SSRF host bypasses and DNS resolution to metadata IPs", async () => {
    const blockedHosts = [
      "metadata.google.internal.",
      "metadata.goog.",
      "::ffff:a9fe:a9fe",
      "0:0:0:0:0:ffff:169.254.169.254",
      "[fe80::1%eth0]",
      "febf::1",
      "fd00:0ec2::0254",
      "2852039166",
      "0xa9fea9fe",
    ];
    for (const host of blockedHosts) {
      expect(EmailService.isBlockedHost(host)).toBe(true);
    }
    expect(EmailService.isBlockedHost("imap.gmail.com")).toBe(false);

    await expect(
      EmailService.assertHostAllowed("IMAP", "rebind.example.com", async () => [
        { address: "169.254.169.254" },
      ]),
    ).rejects.toThrow("blocked address");

    await expect(
      EmailService.assertHostAllowed("IMAP", "rebind6.example.com", async () => [
        { address: "::ffff:a9fe:a9fe" },
      ]),
    ).rejects.toThrow("blocked address");
  });

  it.effect("rejects multi-address recipient smuggling and non-bare account email", () =>
    Effect.gen(function* () {
      const store = makeMemorySecretStore();
      const { transport } = makeFakeTransport();
      const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

      const result = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        const accountEmailErr = yield* Effect.flip(
          email.configure({ ...GMAIL_INPUT, email: "Dev <dev@gmail.com>" }),
        );
        yield* email.configure(GMAIL_INPUT);
        const commaSmuggleErr = yield* Effect.flip(
          email.createDraft({
            to: ["a@x.com, b@x.com, <c@x.com>"],
            subject: "Hi",
            body: "Test",
          }),
        );
        const quotedDraft = yield* email.createDraft({
          to: ['"Smith, Alice" <alice@example.com>'],
          subject: "Hi",
          body: "Test",
        });
        return { accountEmailErr, commaSmuggleErr, quotedDraft };
      }).pipe(Effect.provide(layer));

      expect(result.accountEmailErr._tag).toBe("EmailValidationError");
      expect(result.commaSmuggleErr._tag).toBe("EmailValidationError");
      expect(result.quotedDraft.uid).toBe(99);
    }),
  );
});
