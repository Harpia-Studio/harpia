import {
  EMAIL_PROVIDER_PRESETS,
  type EmailAccountSummary,
  type EmailConfigureInput,
  type EmailProviderPreset,
  type EmailSendMode,
  type EmailTlsMode,
} from "@harpia/contracts";

export interface EmailSettingsDraft {
  readonly accountId: string | null;
  readonly label: string;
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
  readonly storedImapHost: string | null;
  readonly storedSmtpHost: string | null;
  readonly storedUsername: string | null;
  readonly storedImapTls: EmailTlsMode | null;
  readonly storedSmtpTls: EmailTlsMode | null;
}

export function createEmailSettingsDraftFromAccount(
  account: EmailAccountSummary | null | undefined,
  initialPreset: EmailProviderPreset = "gmail",
): EmailSettingsDraft {
  const preset: EmailProviderPreset = account?.preset ?? initialPreset;
  const meta = EMAIL_PROVIDER_PRESETS[preset];
  const hasStoredPassword = account !== null && account !== undefined;
  return {
    accountId: account?.id ?? null,
    label: account?.label ?? "",
    preset,
    email: account?.email ?? "",
    username: account?.username && account.username !== account.email ? account.username : "",
    displayName: account?.displayName ?? "",
    password: "",
    imapHost: account?.imapHost ?? meta.imapHost,
    imapPort: String(account?.imapPort ?? meta.imapPort),
    imapTls: account?.imapTls ?? meta.imapTls,
    smtpHost: account?.smtpHost ?? meta.smtpHost,
    smtpPort: String(account?.smtpPort ?? meta.smtpPort),
    smtpTls: account?.smtpTls ?? meta.smtpTls,
    draftsFolder: account?.draftsFolder ?? meta.draftsFolder,
    sendMode: account?.sendMode ?? "draft_only",
    hasStoredPassword,
    storedImapHost: account?.imapHost ?? null,
    storedSmtpHost: account?.smtpHost ?? null,
    storedUsername: account?.username ?? null,
    storedImapTls: account?.imapTls ?? null,
    storedSmtpTls: account?.smtpTls ?? null,
  };
}

export function canReuseStoredEmailPassword(draft: EmailSettingsDraft): boolean {
  if (!draft.hasStoredPassword) return false;
  const normalizeHost = (value: string | null) => (value ?? "").trim().toLowerCase();
  const effectiveUsername = draft.username.trim() || draft.email.trim();
  return (
    normalizeHost(draft.storedImapHost) === normalizeHost(draft.imapHost) &&
    normalizeHost(draft.storedSmtpHost) === normalizeHost(draft.smtpHost) &&
    (draft.storedUsername ?? "").trim() === effectiveUsername &&
    !(draft.storedImapTls !== "none" && draft.imapTls === "none") &&
    !(draft.storedSmtpTls !== "none" && draft.smtpTls === "none")
  );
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
  if (!canReuseStoredEmailPassword(draft) && draft.password.trim().length === 0) {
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
  const label = draft.label.trim();
  const username = draft.username.trim();
  const displayName = draft.displayName.trim();
  const password = draft.password.trim();
  const draftsFolder = draft.draftsFolder.trim();
  return {
    ...(draft.accountId ? { accountId: draft.accountId } : {}),
    ...(label.length > 0 ? { label } : {}),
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
