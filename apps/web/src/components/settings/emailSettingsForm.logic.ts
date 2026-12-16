import {
  EMAIL_PROVIDER_PRESETS,
  type EmailConfigureInput,
  type EmailProviderPreset,
  type EmailSendMode,
  type EmailStatusSnapshot,
  type EmailTlsMode,
} from "@harpia/contracts";

export interface StoredEmailCredentialScope {
  readonly imapHost: string;
  readonly smtpHost: string;
  readonly username: string;
  readonly imapTls: EmailTlsMode;
  readonly smtpTls: EmailTlsMode;
}

export interface EmailSettingsDraft {
  readonly preset: EmailProviderPreset;
  readonly email: string;
  readonly username: string;
  readonly displayName: string;
  readonly password: string;
  readonly imapHost: string;
  readonly imapPort: string;
  readonly imapTls: EmailTlsMode;
  readonly smtpHost: string;
  readonly smtpPort: string;
  readonly smtpTls: EmailTlsMode;
  readonly draftsFolder: string;
  readonly sendMode: EmailSendMode;
  readonly hasStoredPassword: boolean;
  readonly storedCredentialScope: StoredEmailCredentialScope | null;
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%[^/\s]*$/, "")
    .replace(/\.+$/, "");
}

export function canReuseStoredPassword(draft: EmailSettingsDraft): boolean {
  if (!draft.hasStoredPassword) return false;
  const scope = draft.storedCredentialScope;
  if (!scope) return true;
  const effectiveUsername = draft.username.trim() || draft.email.trim();
  return (
    normalizeHost(draft.imapHost) === normalizeHost(scope.imapHost) &&
    normalizeHost(draft.smtpHost) === normalizeHost(scope.smtpHost) &&
    effectiveUsername === scope.username.trim() &&
    !(scope.imapTls !== "none" && draft.imapTls === "none") &&
    !(scope.smtpTls !== "none" && draft.smtpTls === "none")
  );
}

export function createEmailSettingsDraft(
  status: EmailStatusSnapshot | null | undefined,
): EmailSettingsDraft {
  const preset: EmailProviderPreset = status?.preset ?? "gmail";
  const meta = EMAIL_PROVIDER_PRESETS[preset];
  const hasStoredPassword =
    status !== null && status !== undefined && status.status !== "not_connected";
  const imapHost = status?.imapHost ?? meta.imapHost;
  const smtpHost = status?.smtpHost ?? meta.smtpHost;
  const imapTls = status?.imapTls ?? meta.imapTls;
  const smtpTls = status?.smtpTls ?? meta.smtpTls;
  const email = status?.email ?? "";
  const storedUsername = status?.username ?? email;
  return {
    preset,
    email,
    username: status?.username && status.username !== status.email ? status.username : "",
    displayName: status?.displayName ?? "",
    password: "",
    imapHost,
    imapPort: String(status?.imapPort ?? meta.imapPort),
    imapTls,
    smtpHost,
    smtpPort: String(status?.smtpPort ?? meta.smtpPort),
    smtpTls,
    draftsFolder: status?.draftsFolder ?? meta.draftsFolder,
    sendMode: status?.sendMode ?? "draft_only",
    hasStoredPassword,
    storedCredentialScope: hasStoredPassword
      ? {
          imapHost,
          smtpHost,
          username: storedUsername,
          imapTls,
          smtpTls,
        }
      : null,
  };
}

export function applyEmailPreset(
  draft: EmailSettingsDraft,
  preset: EmailProviderPreset,
): EmailSettingsDraft {
  const meta = EMAIL_PROVIDER_PRESETS[preset];
  return {
    ...draft,
    preset,
    imapHost: preset === "custom" ? draft.imapHost : meta.imapHost,
    imapPort: String(meta.imapPort),
    imapTls: meta.imapTls,
    smtpHost: preset === "custom" ? draft.smtpHost : meta.smtpHost,
    smtpPort: String(meta.smtpPort),
    smtpTls: meta.smtpTls,
    draftsFolder: meta.draftsFolder,
  };
}

function parsePort(raw: string): number | null {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
  return parsed;
}

export type EmailDraftValidationError =
  | "missing_email"
  | "missing_password"
  | "missing_imap_host"
  | "invalid_imap_port"
  | "missing_smtp_host"
  | "invalid_smtp_port";

export function validateEmailDraft(draft: EmailSettingsDraft): EmailDraftValidationError | null {
  const email = draft.email.trim();
  if (email.length < 3 || !email.includes("@")) return "missing_email";
  if (!canReuseStoredPassword(draft) && draft.password.trim().length === 0) {
    return "missing_password";
  }
  if (draft.imapHost.trim().length === 0) return "missing_imap_host";
  if (parsePort(draft.imapPort) === null) return "invalid_imap_port";
  if (draft.smtpHost.trim().length === 0) return "missing_smtp_host";
  if (parsePort(draft.smtpPort) === null) return "invalid_smtp_port";
  return null;
}

export function buildEmailConfigureInput(draft: EmailSettingsDraft): EmailConfigureInput | null {
  const imapPort = parsePort(draft.imapPort);
  const smtpPort = parsePort(draft.smtpPort);
  if (imapPort === null || smtpPort === null) return null;
  const username = draft.username.trim();
  const displayName = draft.displayName.trim();
  const password = draft.password.trim();
  const draftsFolder = draft.draftsFolder.trim();
  return {
    preset: draft.preset,
    email: draft.email.trim(),
    ...(username.length > 0 ? { username } : {}),
    ...(displayName.length > 0 ? { displayName } : {}),
    ...(password.length > 0 ? { password } : {}),
    imapHost: draft.imapHost.trim(),
    imapPort,
    imapTls: draft.imapTls,
    smtpHost: draft.smtpHost.trim(),
    smtpPort,
    smtpTls: draft.smtpTls,
    ...(draftsFolder.length > 0 ? { draftsFolder } : {}),
    sendMode: draft.sendMode,
  };
}
