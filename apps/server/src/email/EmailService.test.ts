import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

      const configured = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        return yield* email.configure(GMAIL_INPUT);
      }).pipe(Effect.provide(layer));

      const exitDraftOnly = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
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
        yield* email.configure({
          ...GMAIL_INPUT,
          accountId: configured.defaultAccountId!,
          password: "",
          sendMode: "allow_send",
        });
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

      const result = yield* Effect.gen(function* () {
        const email = yield* EmailService.EmailService;
        const configured = yield* email.configure(GMAIL_INPUT);
        const accountId = configured.defaultAccountId!;

        const hostChanged = yield* Effect.flip(
          email.test({
            config: { ...GMAIL_INPUT, accountId, password: "", imapHost: "evil.example.com" },
          }),
        );
        const usernameChanged = yield* Effect.flip(
          email.configure({
            ...GMAIL_INPUT,
            accountId,
            password: "",
            username: "other@gmail.com",
          }),
        );
        const tlsDowngraded = yield* Effect.flip(
          email.configure({
            ...GMAIL_INPUT,
            accountId,
            preset: "custom",
            password: "",
            smtpTls: "none",
          }),
        );
        const reused = yield* email.configure({
          ...GMAIL_INPUT,
          accountId,
          password: "",
          label: "Updated Gmail",
        });
        return { hostChanged, usernameChanged, tlsDowngraded, reused };
      }).pipe(Effect.provide(layer));

      expect(result.hostChanged._tag).toBe("EmailValidationError");
      expect(result.hostChanged.message).toContain("must be re-entered");
      expect(result.usernameChanged._tag).toBe("EmailValidationError");
      expect(result.usernameChanged.message).toContain("must be re-entered");
      expect(result.tlsDowngraded._tag).toBe("EmailValidationError");
      expect(result.tlsDowngraded.message).toContain("must be re-entered");
      expect(result.reused.connected).toBe(true);
      expect(result.reused.accounts[0]?.label).toBe("Updated Gmail");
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

  it.effect(
    "supports multiple accounts (Gmail + Outlook), per-account sendMode, setDefault, and selective disconnect",
    () =>
      Effect.gen(function* () {
        const store = makeMemorySecretStore();
        const { transport, calls } = makeFakeTransport();
        const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

        const outlookInput: EmailConfigureInput = {
          preset: "outlook",
          label: "Work Hotmail",
          email: "work@hotmail.com",
          password: "outlook-app-password",
          imapHost: EMAIL_PROVIDER_PRESETS.outlook.imapHost,
          imapPort: EMAIL_PROVIDER_PRESETS.outlook.imapPort,
          imapTls: EMAIL_PROVIDER_PRESETS.outlook.imapTls,
          smtpHost: EMAIL_PROVIDER_PRESETS.outlook.smtpHost,
          smtpPort: EMAIL_PROVIDER_PRESETS.outlook.smtpPort,
          smtpTls: EMAIL_PROVIDER_PRESETS.outlook.smtpTls,
          draftsFolder: EMAIL_PROVIDER_PRESETS.outlook.draftsFolder,
          sendMode: "allow_send",
        };

        const outcome = yield* Effect.gen(function* () {
          const email = yield* EmailService.EmailService;
          const afterGmail = yield* email.configure({ ...GMAIL_INPUT, label: "Personal" });
          const afterBoth = yield* email.configure(outlookInput);
          const gmailSendErr = yield* Effect.flip(
            email.sendEmail({
              account: "Personal",
              to: ["a@example.com"],
              subject: "Blocked",
              body: "body",
            }),
          );
          const outlookSent = yield* email.sendEmail({
            account: "work@hotmail.com",
            to: ["b@example.com"],
            subject: "Allowed",
            body: "body",
          });
          const outlookId = afterBoth.accounts.find((a) => a.email === "work@hotmail.com")!.id;
          const afterDefaultSwitch = yield* email.setDefault({ accountId: outlookId });
          const afterRemoveGmail = yield* email.disconnect({
            accountId: afterGmail.defaultAccountId!,
          });
          return {
            afterBoth,
            gmailSendErr,
            outlookSent,
            afterDefaultSwitch,
            afterRemoveGmail,
          };
        }).pipe(Effect.provide(layer));

        expect(outcome.afterBoth.accountCount).toBe(2);
        expect(outcome.afterBoth.connectedCount).toBe(2);
        expect(outcome.gmailSendErr._tag).toBe("EmailSendDisabledError");
        expect(outcome.outlookSent.accepted).toEqual(["b@example.com"]);
        expect(calls.sent).toHaveLength(1);
        expect(outcome.afterDefaultSwitch.email).toBe("work@hotmail.com");
        expect(outcome.afterRemoveGmail.accountCount).toBe(1);
        expect(outcome.afterRemoveGmail.email).toBe("work@hotmail.com");
      }),
  );

  it.effect(
    "preserves concurrent config mutations and avoids id collisions while configure tests a connection",
    () =>
      Effect.gen(function* () {
        const store = makeMemorySecretStore();
        let releaseFirstTest!: () => void;
        let markFirstTestStarted!: () => void;
        const firstTestStarted = new Promise<void>((resolve) => {
          markFirstTestStarted = resolve;
        });
        const firstTestGate = new Promise<void>((resolve) => {
          releaseFirstTest = resolve;
        });
        let callIndex = 0;
        const { transport } = makeFakeTransport({
          testConnection: async () => {
            const idx = callIndex++;
            if (idx === 0) {
              markFirstTestStarted();
              await firstTestGate;
            }
            return {
              ok: true,
              imapOk: true,
              smtpOk: true,
              detectedDraftsFolder: "[Gmail]/Rascunhos",
              mailboxCount: 7,
              error: null,
            };
          },
        });
        const layer = EmailService.layerWithTransport(transport).pipe(Layer.provide(store.layer));

        const finalStatus = yield* Effect.gen(function* () {
          const email = yield* EmailService.EmailService;
          const firstFiber = yield* Effect.forkChild(
            email.configure({ ...GMAIL_INPUT, label: "First Gmail" }),
          );
          yield* Effect.promise(() => firstTestStarted);
          yield* email.configure({ ...GMAIL_INPUT, label: "Second Gmail" });
          releaseFirstTest();
          yield* Fiber.join(firstFiber);
          return yield* email.status();
        }).pipe(Effect.provide(layer));

        expect(finalStatus.accountCount).toBe(2);
        const ids = finalStatus.accounts.map((a) => a.id);
        expect(new Set(ids).size).toBe(2);
        expect(finalStatus.accounts.map((a) => a.label).sort()).toEqual([
          "First Gmail",
          "Second Gmail",
        ]);
      }),
  );
});
