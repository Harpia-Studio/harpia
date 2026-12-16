import * as Schema from "effect/Schema";

export const EmailProviderPreset = Schema.Literals([
  "gmail",
  "icloud",
  "fastmail",
  "outlook",
  "yahoo",
  "custom",
]);
export type EmailProviderPreset = typeof EmailProviderPreset.Type;

export const EmailTlsMode = Schema.Literals(["tls", "starttls", "none"]);
export type EmailTlsMode = typeof EmailTlsMode.Type;

export const EmailSendMode = Schema.Literals(["draft_only", "allow_send"]);
export type EmailSendMode = typeof EmailSendMode.Type;

export const EmailConnectionStatus = Schema.Literals(["not_connected", "connected", "auth_failed"]);
export type EmailConnectionStatus = typeof EmailConnectionStatus.Type;

export interface EmailProviderPresetMetadata {
  readonly id: EmailProviderPreset;
  readonly label: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapTls: EmailTlsMode;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpTls: EmailTlsMode;
  readonly draftsFolder: string;
  readonly supportsGmRaw: boolean;
  readonly appPasswordUrl: string | null;
  readonly setupHint: string;
  readonly note?: string;
}

export const EMAIL_PROVIDER_PRESETS: Readonly<
  Record<EmailProviderPreset, EmailProviderPresetMetadata>
> = {
  gmail: {
    id: "gmail",
    label: "Gmail",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: "tls",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: "tls",
    draftsFolder: "[Gmail]/Drafts",
    supportsGmRaw: true,
    appPasswordUrl: "https://myaccount.google.com/apppasswords",
    setupHint:
      "Enable 2-Step Verification on your Google Account, generate a 16-character App Password, and paste it below.",
  },
  icloud: {
    id: "icloud",
    label: "iCloud Mail",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    imapTls: "tls",
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpTls: "starttls",
    draftsFolder: "Drafts",
    supportsGmRaw: false,
    appPasswordUrl: "https://account.apple.com/account/manage",
    setupHint:
      "Sign in to account.apple.com, open Sign-In and Security -> App-Specific Passwords, and generate a password for Harpia.",
  },
  fastmail: {
    id: "fastmail",
    label: "Fastmail",
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    imapTls: "tls",
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    smtpTls: "tls",
    draftsFolder: "Drafts",
    supportsGmRaw: false,
    appPasswordUrl: "https://app.fastmail.com/settings/security/tokens",
    setupHint:
      "Open Fastmail Settings -> Privacy & Security -> Integrations -> New app password with IMAP and SMTP access.",
  },
  outlook: {
    id: "outlook",
    label: "Outlook / Hotmail / M365",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapTls: "tls",
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpTls: "starttls",
    draftsFolder: "Drafts",
    supportsGmRaw: false,
    appPasswordUrl: "https://account.live.com/proofs/manage/additional",
    setupHint:
      "Use an app password from your Microsoft Account security settings when IMAP/SMTP auth is enabled on your tenant.",
    note: "Microsoft deprecated basic IMAP/SMTP authentication on most Outlook.com and Microsoft 365 tenants. If authentication fails, verify whether your tenant allows SMTP AUTH / IMAP app passwords.",
  },
  yahoo: {
    id: "yahoo",
    label: "Yahoo Mail",
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    imapTls: "tls",
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465,
    smtpTls: "tls",
    draftsFolder: "Draft",
    supportsGmRaw: false,
    appPasswordUrl: "https://login.yahoo.com/myaccount/security/app-password/",
    setupHint:
      "Open Yahoo Account Security -> Generate and manage app passwords, then paste the generated password below.",
  },
  custom: {
    id: "custom",
    label: "Custom IMAP / SMTP",
    imapHost: "",
    imapPort: 993,
    imapTls: "tls",
    smtpHost: "",
    smtpPort: 465,
    smtpTls: "tls",
    draftsFolder: "Drafts",
    supportsGmRaw: false,
    appPasswordUrl: null,
    setupHint:
      "Works with corporate mail servers, Zoho, Proton Mail Bridge (127.0.0.1), and any standard IMAP/SMTP provider.",
  },
};

export const EMAIL_PROVIDER_PRESET_LIST: ReadonlyArray<EmailProviderPresetMetadata> = [
  EMAIL_PROVIDER_PRESETS.gmail,
  EMAIL_PROVIDER_PRESETS.icloud,
  EMAIL_PROVIDER_PRESETS.fastmail,
  EMAIL_PROVIDER_PRESETS.outlook,
  EMAIL_PROVIDER_PRESETS.yahoo,
  EMAIL_PROVIDER_PRESETS.custom,
];

const EmailPort = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(65535),
);

export const EmailAccountSummary = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  isDefault: Schema.Boolean,
  status: EmailConnectionStatus,
  preset: EmailProviderPreset,
  email: Schema.String,
  username: Schema.String,
  displayName: Schema.NullOr(Schema.String),
  imapHost: Schema.String,
  imapPort: EmailPort,
  imapTls: EmailTlsMode,
  smtpHost: Schema.String,
  smtpPort: EmailPort,
  smtpTls: EmailTlsMode,
  draftsFolder: Schema.String,
  sendMode: EmailSendMode,
  lastVerifiedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type EmailAccountSummary = typeof EmailAccountSummary.Type;

export const EmailStatusSnapshot = Schema.Struct({
  connected: Schema.Boolean,
  status: EmailConnectionStatus,
  defaultAccountId: Schema.NullOr(Schema.String),
  accountCount: Schema.Int,
  connectedCount: Schema.Int,
  accounts: Schema.Array(EmailAccountSummary),
  preset: Schema.NullOr(EmailProviderPreset),
  email: Schema.NullOr(Schema.String),
  username: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  imapHost: Schema.NullOr(Schema.String),
  imapPort: Schema.NullOr(EmailPort),
  imapTls: Schema.NullOr(EmailTlsMode),
  smtpHost: Schema.NullOr(Schema.String),
  smtpPort: Schema.NullOr(EmailPort),
  smtpTls: Schema.NullOr(EmailTlsMode),
  draftsFolder: Schema.NullOr(Schema.String),
  sendMode: EmailSendMode,
  lastVerifiedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type EmailStatusSnapshot = typeof EmailStatusSnapshot.Type;

export const EmailConfigureInput = Schema.Struct({
  /** Existing account id when updating; omit to add a new account. */
  accountId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  label: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  setAsDefault: Schema.optional(Schema.Boolean),
  preset: EmailProviderPreset,
  email: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320)),
  username: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
  displayName: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  /** Omit or leave empty when updating an existing account to keep the stored password. */
  password: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  imapHost: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  imapPort: EmailPort,
  imapTls: EmailTlsMode,
  smtpHost: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  smtpPort: EmailPort,
  smtpTls: EmailTlsMode,
  draftsFolder: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
  sendMode: EmailSendMode,
});
export type EmailConfigureInput = typeof EmailConfigureInput.Type;

export const EmailTestInput = Schema.Struct({
  accountId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  config: Schema.optional(EmailConfigureInput),
});
export type EmailTestInput = typeof EmailTestInput.Type;

export const EmailDisconnectInput = Schema.Struct({
  /** Omit to disconnect all accounts; pass an accountId to remove just that account. */
  accountId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
});
export type EmailDisconnectInput = typeof EmailDisconnectInput.Type;

export const EmailSetDefaultInput = Schema.Struct({
  accountId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
});
export type EmailSetDefaultInput = typeof EmailSetDefaultInput.Type;

export const EmailTestResult = Schema.Struct({
  ok: Schema.Boolean,
  imapOk: Schema.Boolean,
  smtpOk: Schema.Boolean,
  detectedDraftsFolder: Schema.NullOr(Schema.String),
  mailboxCount: Schema.Int,
  error: Schema.NullOr(Schema.String),
});
export type EmailTestResult = typeof EmailTestResult.Type;

export class EmailRpcError extends Schema.TaggedError<EmailRpcError>()("EmailRpcError", {
  message: Schema.String,
}) {}
