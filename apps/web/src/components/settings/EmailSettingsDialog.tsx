import {
  EMAIL_PROVIDER_PRESET_LIST,
  EMAIL_PROVIDER_PRESETS,
  type EmailAccountSummary,
  type EmailProviderPreset,
  type EmailSendMode,
  type EmailStatusSnapshot,
  type EmailTestResult,
  type EmailTlsMode,
  type EnvironmentId,
} from "@harpia/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  MailIcon,
  PlusIcon,
  StarIcon,
} from "lucide-react";
import { useId, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { emailEnvironment } from "../../state/email";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { HarpiaFeatureInfo } from "../HarpiaFeature";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  applyEmailPreset,
  buildEmailConfigureInput,
  canReuseStoredEmailPassword,
  createEmailSettingsDraftFromAccount,
  validateEmailDraft,
  type EmailSettingsDraft,
} from "./emailSettingsForm.logic";

export function EmailFeatureInfo() {
  const gt = useGT();
  return (
    <HarpiaFeatureInfo
      feature="Built-in Email"
      badge={
        <Badge variant="success" size="sm">
          <T>100% Local & Private</T>
        </Badge>
      }
      tooltip={gt`How Built-in Email works and why it uses an App Password`}
      ariaLabel={gt`Learn how Built-in Email works`}
      tagline={
        <T>
          Direct IMAP & SMTP from your machine with zero cloud brokers and zero third-party OAuth
          proxies.
        </T>
      }
      matrix={{
        aspectHeader: <T>Guarantee</T>,
        beforeHeader: <T>Cloud MCP brokers</T>,
        afterHeader: <T>Harpia Built-in</T>,
        rows: [
          {
            id: "traffic",
            label: <T>Email traffic</T>,
            before: <T>External relay</T>,
            beforeTone: "warning",
            after: <T>Direct TLS</T>,
          },
          {
            id: "credentials",
            label: <T>Credentials</T>,
            before: <T>Stored in cloud</T>,
            beforeTone: "warning",
            after: <T>Local 0600 vault</T>,
          },
          {
            id: "scope",
            label: <T>Access scope</T>,
            before: <T>Central OAuth app</T>,
            beforeTone: "muted",
            after: <T>Scoped App Password</T>,
          },
          {
            id: "send-guard",
            label: <T>Send guard</T>,
            before: <T>Prompt-only</T>,
            beforeTone: "muted",
            after: <T>Server draft_only</T>,
          },
        ],
      }}
      steps={{
        heading: <T>Why we use an App Password</T>,
        items: [
          {
            id: "direct",
            title: <T>100% local, zero cloud proxy</T>,
            description: (
              <T>
                Public Gmail OAuth requires a centralized cloud app to hold client secrets and proxy
                auth. An App Password lets Harpia talk straight from your machine to Gmail, iCloud,
                Fastmail, Outlook/Hotmail, Yahoo, or corporate IMAP/SMTP servers.
              </T>
            ),
          },
          {
            id: "secret-store",
            title: <T>Stored only in your local secret store</T>,
            description: (
              <T>
                Your App Password is saved locally with restricted file permissions and is never
                exposed to settings files, logs, or agent prompts.
              </T>
            ),
          },
          {
            id: "revocable",
            title: <T>Revocable in one click</T>,
            description: (
              <T>
                App Passwords are isolated from your main account password and can be revoked
                anytime in your mail provider's security settings.
              </T>
            ),
          },
        ],
      }}
      sections={[
        {
          id: "safety",
          heading: <T>Built-in agent safety</T>,
          items: [
            {
              id: "draft-only",
              title: <T>Drafts only by default</T>,
              badge: (
                <Badge variant="secondary" size="sm">
                  <T>Recommended</T>
                </Badge>
              ),
              description: (
                <T>
                  Agents can search, read, and save threaded drafts while SMTP sending stays hidden
                  and blocked server-side per account until you explicitly opt in.
                </T>
              ),
            },
            {
              id: "jit",
              title: <T>Just-in-Time loading</T>,
              badge: (
                <Badge variant="success" size="sm">
                  <T>6 native tools</T>
                </Badge>
              ),
              description: (
                <T>
                  Tools stay hidden when disconnected and load only when an agent asks for them.
                </T>
              ),
            },
          ],
        },
      ]}
    />
  );
}

export function useEmailSettingsDialog(options: {
  readonly environmentId: EnvironmentId;
  readonly status: EmailStatusSnapshot | null | undefined;
}) {
  const [session, setSession] = useState<{ readonly id: number } | null>(null);
  const sessions = useRef(0);
  const open = () => setSession({ id: ++sessions.current });
  const dialog = (
    <Dialog
      open={session !== null}
      onOpenChange={(next) => {
        if (!next) setSession(null);
      }}
    >
      <DialogPopup className="max-w-3xl">
        {session === null ? null : (
          <EmailSettingsForm
            key={session.id}
            environmentId={options.environmentId}
            status={options.status}
            onClose={() => setSession((current) => (current?.id === session.id ? null : current))}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
  return { open, dialog };
}

function EmailSettingsForm({
  environmentId,
  status,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: EmailStatusSnapshot | null | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const idPrefix = useId();
  const accounts = status?.accounts ?? [];
  const initialSelected =
    accounts.find((a) => a.id === status?.defaultAccountId) ?? accounts[0] ?? null;

  const [selectedId, setSelectedId] = useState<string | "new">(() =>
    initialSelected ? initialSelected.id : "new",
  );
  const [draft, setDraft] = useState<EmailSettingsDraft>(() =>
    createEmailSettingsDraftFromAccount(initialSelected),
  );
  const [showAdvanced, setShowAdvanced] = useState(() => draft.preset === "custom");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [testResult, setTestResult] = useState<EmailTestResult | null>(null);

  const configure = useAtomCommand(emailEnvironment.configure, { reportFailure: false });
  const testConnection = useAtomCommand(emailEnvironment.test, { reportFailure: false });
  const disconnect = useAtomCommand(emailEnvironment.disconnect, { reportFailure: false });
  const setDefault = useAtomCommand(emailEnvironment.setDefault, { reportFailure: false });

  const selectedAccount: EmailAccountSummary | null =
    selectedId === "new" ? null : (accounts.find((a) => a.id === selectedId) ?? null);
  const presetMeta = EMAIL_PROVIDER_PRESETS[draft.preset];
  const canReusePassword = canReuseStoredEmailPassword(draft);
  const validationError = validateEmailDraft(draft);
  const busy = saving || testing || disconnecting || settingDefault;

  const selectAccount = (account: EmailAccountSummary) => {
    setSelectedId(account.id);
    setDraft(createEmailSettingsDraftFromAccount(account));
    setShowAdvanced(account.preset === "custom");
    setTestResult(null);
  };

  const startNewAccount = () => {
    const usedPresets = new Set(accounts.map((a) => a.preset));
    const nextPreset: EmailProviderPreset = !usedPresets.has("gmail")
      ? "gmail"
      : !usedPresets.has("outlook")
        ? "outlook"
        : !usedPresets.has("icloud")
          ? "icloud"
          : "gmail";
    setSelectedId("new");
    setDraft(createEmailSettingsDraftFromAccount(null, nextPreset));
    setShowAdvanced(false);
    setTestResult(null);
  };

  const handlePresetChange = (value: string | null) => {
    if (!value || !(value in EMAIL_PROVIDER_PRESETS)) return;
    const nextPreset = value as EmailProviderPreset;
    setDraft((prev) => applyEmailPreset(prev, nextPreset));
    setTestResult(null);
    if (nextPreset === "custom") setShowAdvanced(true);
  };

  const handleTest = async () => {
    const config = buildEmailConfigureInput(draft);
    if (!config || validationError !== null) return;
    setTesting(true);
    setTestResult(null);
    const result = await testConnection({ environmentId, input: { config } });
    setTesting(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Connection test failed`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setTestResult(result.value);
    if (result.value.ok && result.value.detectedDraftsFolder) {
      setDraft((prev) => ({
        ...prev,
        draftsFolder: result.value.detectedDraftsFolder ?? prev.draftsFolder,
      }));
    }
  };

  const handleSave = async () => {
    const config = buildEmailConfigureInput(draft);
    if (!config || validationError !== null) return;
    setSaving(true);
    const result = await configure({ environmentId, input: config });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't connect Email`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    const savedAccount =
      (config.accountId
        ? result.value.accounts.find((a) => a.id === config.accountId)
        : result.value.accounts.findLast(
            (a) =>
              a.email.toLowerCase() === config.email.toLowerCase() && a.preset === config.preset,
          )) ?? result.value.accounts.at(-1);
    if (savedAccount) {
      setSelectedId(savedAccount.id);
      setDraft(createEmailSettingsDraftFromAccount(savedAccount));
    }
    setTestResult(null);
    toastManager.add({
      type: "success",
      title: gt`Email account saved`,
      description:
        config.sendMode === "allow_send"
          ? gt`Agents can now read, draft, and send emails on this account.`
          : gt`Agents can now read emails and create drafts on this account.`,
    });
  };

  const handleSetDefault = async () => {
    if (!selectedAccount || selectedAccount.isDefault) return;
    setSettingDefault(true);
    const result = await setDefault({
      environmentId,
      input: { accountId: selectedAccount.id },
    });
    setSettingDefault(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't update default account`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Default email account updated`,
    });
  };

  const handleRemove = async () => {
    if (!selectedAccount) return;
    setDisconnecting(true);
    const result = await disconnect({
      environmentId,
      input: { accountId: selectedAccount.id },
    });
    setDisconnecting(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't remove account`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    const next =
      result.value.accounts.find((a) => a.id === result.value.defaultAccountId) ??
      result.value.accounts[0] ??
      null;
    if (next) {
      setSelectedId(next.id);
      setDraft(createEmailSettingsDraftFromAccount(next));
      setShowAdvanced(next.preset === "custom");
    } else {
      setSelectedId("new");
      setDraft(createEmailSettingsDraftFromAccount(null));
      setShowAdvanced(false);
    }
    setTestResult(null);
    toastManager.add({
      type: "success",
      title: gt`Email account removed`,
    });
  };

  const tlsLabel = (mode: EmailTlsMode, kind: "imap" | "smtp") => {
    if (mode === "tls") return kind === "imap" ? gt`TLS (993)` : gt`TLS (465)`;
    if (mode === "starttls") return kind === "imap" ? gt`STARTTLS (143)` : gt`STARTTLS (587)`;
    return gt`None (local only)`;
  };

  const connectedCount = accounts.filter((a) => a.status === "connected").length;

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <span className="inline-flex items-center gap-2">
            <MailIcon aria-hidden className="size-4 text-muted-foreground" />
            <T>Built-in Email (IMAP & SMTP)</T>
            <EmailFeatureInfo />
          </span>
        </DialogTitle>
        <DialogDescription>
          <T>
            Connect multiple accounts directly from your machine. Agents use the default account
            unless you specify another by email or label.
          </T>
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-[220px_minmax(0,1fr)]">
          <aside className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 p-2.5">
            <div className="flex items-center justify-between gap-2 px-1.5 pb-1">
              <span className="text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                <T>
                  Accounts (<Var>{accounts.length}</Var>)
                </T>
              </span>
              {connectedCount > 0 ? (
                <Badge variant="success" size="sm">
                  <T>
                    <Var>{connectedCount}</Var> active
                  </T>
                </Badge>
              ) : null}
            </div>

            {accounts.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/60 px-2.5 py-4 text-center text-xs text-muted-foreground">
                <T>No accounts yet. Add Gmail, Outlook/Hotmail, iCloud, or any IMAP server.</T>
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                {accounts.map((account) => {
                  const isActive = selectedId === account.id;
                  return (
                    <button
                      key={account.id}
                      type="button"
                      onClick={() => selectAccount(account)}
                      className={cn(
                        "flex w-full flex-col gap-1 rounded-md border px-2.5 py-2 text-left transition-colors",
                        isActive
                          ? "border-border bg-card text-foreground"
                          : "border-transparent text-muted-foreground hover:bg-card/60 hover:text-foreground",
                      )}
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          aria-hidden
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            account.status === "connected" ? "bg-success" : "bg-destructive",
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                          {account.label}
                        </span>
                        {account.isDefault ? (
                          <Badge variant="secondary" size="sm">
                            <T>Default</T>
                          </Badge>
                        ) : null}
                      </div>
                      <span className="truncate text-2xs text-muted-foreground">
                        {account.email}
                      </span>
                      <div className="flex flex-wrap items-center gap-1">
                        {account.status === "auth_failed" ? (
                          <Badge variant="error" size="sm">
                            <T>Auth failed</T>
                          </Badge>
                        ) : account.sendMode === "allow_send" ? (
                          <Badge variant="success" size="sm">
                            <T>Send enabled</T>
                          </Badge>
                        ) : (
                          <Badge variant="secondary" size="sm">
                            <T>Drafts only</T>
                          </Badge>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="mt-auto pt-2">
              <Button
                variant={selectedId === "new" ? "secondary" : "outline"}
                size="sm"
                className="w-full"
                disabled={busy}
                onClick={startNewAccount}
              >
                <PlusIcon aria-hidden className="size-3.5" />
                <T>Add account</T>
              </Button>
            </div>
          </aside>

          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2.5">
              <span className="truncate text-sm font-medium text-foreground">
                {selectedAccount ? selectedAccount.email : <T>New email account</T>}
              </span>
              {selectedAccount ? (
                selectedAccount.isDefault ? (
                  <Badge variant="secondary" size="sm">
                    <StarIcon aria-hidden className="size-3" />
                    <T>Default account</T>
                  </Badge>
                ) : (
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={busy}
                    onClick={() => void handleSetDefault()}
                  >
                    <StarIcon aria-hidden className="size-3" />
                    <T>Set as default</T>
                  </Button>
                )
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-preset`}>
                  <T>Email provider</T>
                </Label>
                <Select value={draft.preset} onValueChange={handlePresetChange}>
                  <SelectTrigger id={`${idPrefix}-preset`}>
                    <SelectValue>{presetMeta.label}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {EMAIL_PROVIDER_PRESET_LIST.map((preset) => (
                      <SelectItem key={preset.id} value={preset.id}>
                        {preset.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-label`}>
                  <T>Account label</T>
                </Label>
                <Input
                  id={`${idPrefix}-label`}
                  type="text"
                  value={draft.label}
                  placeholder={presetMeta.label}
                  onChange={(e) => setDraft((prev) => ({ ...prev, label: e.target.value }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-email`}>
                  <T>Email address</T>
                </Label>
                <Input
                  id={`${idPrefix}-email`}
                  type="email"
                  value={draft.email}
                  placeholder="you@gmail.com"
                  onChange={(e) => setDraft((prev) => ({ ...prev, email: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-display-name`}>
                  <T>Sender name (optional)</T>
                </Label>
                <Input
                  id={`${idPrefix}-display-name`}
                  type="text"
                  value={draft.displayName}
                  placeholder={gt`Jane Doe`}
                  onChange={(e) => setDraft((prev) => ({ ...prev, displayName: e.target.value }))}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={`${idPrefix}-password`}>
                  <T>App Password</T>
                </Label>
                {presetMeta.appPasswordUrl ? (
                  <a
                    href={presetMeta.appPasswordUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                  >
                    <T>Open app password settings</T>
                    <ExternalLinkIcon aria-hidden className="size-3" />
                  </a>
                ) : null}
              </div>
              <Input
                id={`${idPrefix}-password`}
                type="password"
                autoComplete="new-password"
                value={draft.password}
                placeholder={
                  canReusePassword
                    ? gt`Leave blank to keep stored password`
                    : gt`16-character App Password`
                }
                onChange={(e) => setDraft((prev) => ({ ...prev, password: e.target.value }))}
              />
              <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs text-muted-foreground">
                <p>{presetMeta.setupHint}</p>
                {presetMeta.note ? <p className="text-foreground/80">{presetMeta.note}</p> : null}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>
                <T>Agent send permission</T>
              </Label>
              <ToggleGroup
                value={[draft.sendMode]}
                onValueChange={(values) => {
                  const next = values[0] as EmailSendMode | undefined;
                  if (next) setDraft((prev) => ({ ...prev, sendMode: next }));
                }}
              >
                <ToggleGroupItem value="draft_only">
                  <T>Read & Drafts only (Recommended)</T>
                </ToggleGroupItem>
                <ToggleGroupItem value="allow_send">
                  <T>Read, Drafts & Send</T>
                </ToggleGroupItem>
              </ToggleGroup>
              <p className="text-xs text-muted-foreground">
                {draft.sendMode === "draft_only" ? (
                  <T>
                    Agents can search, read, and save drafts on this account, while SMTP sending is
                    blocked server-side.
                  </T>
                ) : (
                  <T>
                    Agents can send emails directly via SMTP on this account in addition to reading
                    and creating drafts.
                  </T>
                )}
              </p>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                onClick={() => setShowAdvanced((open) => !open)}
              >
                {showAdvanced ? (
                  <ChevronDownIcon aria-hidden className="size-3.5" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-3.5" />
                )}
                <T>Advanced IMAP / SMTP settings</T>
              </button>

              {showAdvanced ? (
                <div className="space-y-3 rounded-md border border-border/60 p-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-username`}>
                        <T>Login username (optional)</T>
                      </Label>
                      <Input
                        id={`${idPrefix}-username`}
                        value={draft.username}
                        placeholder={gt`Defaults to email address`}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, username: e.target.value }))
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-drafts`}>
                        <T>Drafts folder</T>
                      </Label>
                      <Input
                        id={`${idPrefix}-drafts`}
                        value={draft.draftsFolder}
                        placeholder={gt`[Gmail]/Drafts`}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, draftsFolder: e.target.value }))
                        }
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5 sm:col-span-1">
                      <Label htmlFor={`${idPrefix}-imap-host`}>
                        <T>IMAP host</T>
                      </Label>
                      <Input
                        id={`${idPrefix}-imap-host`}
                        value={draft.imapHost}
                        placeholder="imap.gmail.com"
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, imapHost: e.target.value }))
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-imap-port`}>
                        <T>IMAP port</T>
                      </Label>
                      <Input
                        id={`${idPrefix}-imap-port`}
                        value={draft.imapPort}
                        placeholder="993"
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, imapPort: e.target.value }))
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-imap-tls`}>
                        <T>IMAP security</T>
                      </Label>
                      <Select
                        value={draft.imapTls}
                        onValueChange={(value) => {
                          if (value) {
                            setDraft((prev) => ({ ...prev, imapTls: value as EmailTlsMode }));
                          }
                        }}
                      >
                        <SelectTrigger id={`${idPrefix}-imap-tls`}>
                          <SelectValue>{tlsLabel(draft.imapTls, "imap")}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="tls">
                            <T>TLS (993)</T>
                          </SelectItem>
                          <SelectItem value="starttls">
                            <T>STARTTLS (143)</T>
                          </SelectItem>
                          {draft.preset === "custom" ? (
                            <SelectItem value="none">
                              <T>None (local only)</T>
                            </SelectItem>
                          ) : null}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5 sm:col-span-1">
                      <Label htmlFor={`${idPrefix}-smtp-host`}>
                        <T>SMTP host</T>
                      </Label>
                      <Input
                        id={`${idPrefix}-smtp-host`}
                        value={draft.smtpHost}
                        placeholder="smtp.gmail.com"
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, smtpHost: e.target.value }))
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-smtp-port`}>
                        <T>SMTP port</T>
                      </Label>
                      <Input
                        id={`${idPrefix}-smtp-port`}
                        value={draft.smtpPort}
                        placeholder="465"
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, smtpPort: e.target.value }))
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-smtp-tls`}>
                        <T>SMTP security</T>
                      </Label>
                      <Select
                        value={draft.smtpTls}
                        onValueChange={(value) => {
                          if (value) {
                            setDraft((prev) => ({ ...prev, smtpTls: value as EmailTlsMode }));
                          }
                        }}
                      >
                        <SelectTrigger id={`${idPrefix}-smtp-tls`}>
                          <SelectValue>{tlsLabel(draft.smtpTls, "smtp")}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="tls">
                            <T>TLS (465)</T>
                          </SelectItem>
                          <SelectItem value="starttls">
                            <T>STARTTLS (587)</T>
                          </SelectItem>
                          {draft.preset === "custom" ? (
                            <SelectItem value="none">
                              <T>None (local only)</T>
                            </SelectItem>
                          ) : null}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            {testResult ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-muted/20 p-3 text-xs">
                <Badge variant={testResult.ok ? "success" : "error"} size="sm">
                  {testResult.ok ? <T>IMAP & SMTP verified</T> : <T>Connection failed</T>}
                </Badge>
                {testResult.ok ? (
                  <span className="text-muted-foreground">
                    {testResult.detectedDraftsFolder ? (
                      <T>
                        <Var>{testResult.mailboxCount}</Var> mailboxes · Drafts:{" "}
                        <Var>{testResult.detectedDraftsFolder}</Var>
                      </T>
                    ) : (
                      <T>
                        <Var>{testResult.mailboxCount}</Var> mailboxes
                      </T>
                    )}
                  </span>
                ) : (
                  <span className="text-destructive">{testResult.error}</span>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </DialogPanel>

      <DialogFooter>
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {selectedAccount ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void handleRemove()}>
                {disconnecting ? <T>Removing...</T> : <T>Remove</T>}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={busy || validationError !== null}
              onClick={() => void handleTest()}
            >
              {testing ? <T>Testing...</T> : <T>Test connection</T>}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
              <T>Close</T>
            </Button>
            <Button
              variant="default"
              size="sm"
              disabled={busy || validationError !== null}
              onClick={() => void handleSave()}
            >
              {saving ? <T>Connecting...</T> : <T>Save account</T>}
            </Button>
          </div>
        </div>
      </DialogFooter>
    </>
  );
}
