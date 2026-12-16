import { useAtomValue } from "@effect/atom-react";
import {
  boundIssueTrackerScopes,
  hasIssueTrackerTeams,
  issueTrackerBindInput,
  issueTrackerBindingFor,
  issueTrackerBindings,
  issueTrackerConnectFailure,
  issueTrackerScopeOptions,
  issueTrackerSummary,
} from "@harpia/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@harpia/client-runtime/state/runtime";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  BotIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  Loader2Icon,
  PlusIcon,
  UnplugIcon,
} from "lucide-react";
import { useState, type ElementType, type FormEvent } from "react";
import type {
  EnvironmentId,
  IssueTrackerConnection,
  IssueTrackerConnectionList,
  ProjectId,
} from "@harpia/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { GitHubProjectsIcon, JiraIcon, LinearIcon } from "../Icons";
import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
import { CheckboxMark } from "../ui/checkbox";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type TrackerIcon = ElementType<{ className?: string }>;

const TRACKER_ICONS: Partial<Record<string, TrackerIcon>> = {
  "github-projects": GitHubProjectsIcon,
  jira: JiraIcon,
  linear: LinearIcon,
};

export function IssueTrackerSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const title = gt`Issue trackers`;
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canAddAccounts =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueTrackerAccounts === true;
  const trackers = query.data?.trackers ?? [];
  const accounts = query.data?.accounts ?? [];
  if (query.data === null && query.isPending) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-8 w-full" />
        </div>
      </SettingsSection>
    );
  }
  if (query.data === null && query.error !== null) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <SettingsRow
          title={gt`Could not load issue trackers`}
          description={query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  if (trackers.length === 0) return null;
  return (
    <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
      {trackers.flatMap((tracker) => {
        const added = accounts.filter((account) => account.tracker === tracker.tracker);
        const canAddAccount = canAddAccounts && (tracker.connected || added.length > 0);
        return [tracker, ...added].map((account) => (
          <TrackerRow
            key={`${tracker.tracker}-${account.accountId ?? ""}-${environmentId}`}
            environmentId={environmentId}
            tracker={account}
            bindings={issueTrackerBindings(query.data)}
            refreshing={query.isPending}
            refreshFailed={query.error !== null}
            canAddAccount={canAddAccount && account.accountId === undefined}
          />
        ));
      })}
    </SettingsSection>
  );
}

function QuickConnectForm({
  tracker,
  inputId,
  drafts,
  onDraftsChange,
  busy,
  failure,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly inputId: string;
  readonly drafts: Readonly<Record<string, string>>;
  readonly onDraftsChange: (values: Readonly<Record<string, string>>) => void;
  readonly busy: boolean;
  readonly failure: string | null;
  readonly submitLabel: string;
  readonly onSubmit: (token: string) => Promise<boolean>;
  readonly onCancel?: () => void;
}) {
  const gt = useGT();
  const [token, setToken] = useState("");
  const [revealed, setRevealed] = useState(false);
  const fields = tracker.credential.fields ?? [];

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || busy) return;
    const ok = await onSubmit(trimmed);
    if (ok) setToken("");
  };

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="flex flex-col gap-3 rounded-lg border border-border/70 bg-muted/20 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <label htmlFor={inputId} className="text-xs font-medium text-foreground">
            {tracker.credential.label}
          </label>
          <span className="text-2xs text-muted-foreground">
            <T>Encrypted and stored on this server.</T>
          </span>
        </div>
        {tracker.credential.helpUrl ? (
          <Button
            size="xs"
            variant="outline"
            render={
              <a href={tracker.credential.helpUrl} target="_blank" rel="noreferrer noopener" />
            }
          >
            <KeyRoundIcon className="size-3" />
            <span>
              <T>Get API key</T>
            </span>
            <ExternalLinkIcon aria-hidden className="size-3 opacity-70" />
          </Button>
        ) : null}
      </div>

      {tracker.tracker === "linear" ? (
        <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
          <BotIcon className="size-3 shrink-0 text-primary" />
          <span>
            <T>Unlocks Kanban board, chat sidebar task linking, and native AI Linear tools.</T>
          </span>
        </div>
      ) : null}

      {fields.length > 0 ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {fields.map((field) => (
            <label key={field.key} className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-muted-foreground">{field.label}</span>
              <Input
                id={`${inputId}-${field.key}`}
                size="sm"
                autoComplete="off"
                spellCheck={false}
                placeholder={field.placeholder ?? undefined}
                value={drafts[field.key] ?? ""}
                onChange={(event) => onDraftsChange({ ...drafts, [field.key]: event.target.value })}
              />
            </label>
          ))}
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Input
          id={inputId}
          size="sm"
          type={revealed ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          placeholder={
            tracker.tracker === "linear"
              ? gt`Paste Linear API key (lin_api_…)`
              : tracker.tracker === "github-projects"
                ? gt`Paste GitHub personal access token (ghp_… or github_pat_…)`
                : gt`Paste ${{ label: tracker.credential.label.toLowerCase() }}…`
          }
          value={token}
          onChange={(event) => setToken(event.target.value)}
          className="min-w-0 flex-1"
        />
        <Button
          type="button"
          size="icon-sm"
          variant="outline"
          onClick={() => setRevealed((prev) => !prev)}
          aria-label={revealed ? gt`Hide key` : gt`Show key`}
        >
          {revealed ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
        </Button>
        <Button type="submit" size="sm" disabled={!token.trim() || busy}>
          {busy ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
          <span>{submitLabel}</span>
        </Button>
        {onCancel ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        ) : null}
      </div>

      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
    </form>
  );
}

function TrackerRow({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
  canAddAccount,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
  readonly canAddAccount: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const Icon = TRACKER_ICONS[tracker.tracker];
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `connect ${tracker.displayName}`,
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{
    readonly adding: boolean;
    readonly text: string;
  } | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [replacingKey, setReplacingKey] = useState(false);
  const fields = tracker.credential.fields ?? [];
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(tracker.fields ?? {});

  const submit = async (token: string | null, values = drafts, addAccount = false) => {
    const missing = fields.find((field) => field.optional !== true && !values[field.key]?.trim());
    if (token !== null && missing !== undefined) {
      setFailure({
        adding: addAccount,
        text: gt`Enter the ${{ field: missing.label.toLowerCase() }} first.`,
      });
      return false;
    }
    const submittedFields = Object.fromEntries(
      fields.flatMap((field) => {
        const value = values[field.key]?.trim();
        return value ? [[field.key, value]] : [];
      }),
    );
    setBusy(true);
    setFailure(null);
    const result = await connect({
      environmentId,
      input: {
        tracker: tracker.tracker,
        token,
        ...(addAccount ? { addAccount } : { accountId: tracker.accountId }),
        ...(token === null || Object.keys(submittedFields).length === 0
          ? {}
          : { fields: submittedFields }),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setReplacingKey(false);
      return true;
    }
    const error = squashAtomCommandFailure(result);
    setFailure({
      adding: addAccount,
      text: issueTrackerConnectFailure(error) ?? gt`The request failed.`,
    });
    return false;
  };

  const inputId = `issue-tracker-${tracker.tracker}-${tracker.accountId ?? ""}-${environmentId}`;
  const usable = tracker.connected && tracker.account !== null;
  const summary = issueTrackerSummary(tracker, bindings, messages);
  const showConnectForm = !usable || replacingKey;

  return (
    <div className="first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20">
      <div className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setIsExpanded((open) => !open)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setIsExpanded((open) => !open);
            }
          }}
          className="min-w-0 flex-1 cursor-pointer space-y-1 text-start"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              {Icon ? <Icon className="size-4.5 text-foreground/80" /> : null}
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                  usable
                    ? "bg-success"
                    : tracker.connected
                      ? "bg-destructive"
                      : "bg-muted-foreground/35",
                )}
              />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {tracker.displayName}
            </span>
            {tracker.workspace ? (
              <span className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                {tracker.workspace}
              </span>
            ) : null}
            {usable ? (
              <Badge variant="secondary" size="sm">
                <T>Connected</T>
              </Badge>
            ) : null}
            {tracker.connected && tracker.account === null ? (
              <Badge variant="destructive" size="sm">
                <T>Credential rejected</T>
              </Badge>
            ) : null}
          </div>
          <p className="text-xs leading-normal text-muted-foreground/80">{summary}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!usable && canEdit ? (
            <Button
              type="button"
              size="xs"
              variant={isExpanded ? "ghost" : "outline"}
              onClick={() => setIsExpanded((open) => !open)}
            >
              {isExpanded ? <T>Close</T> : <T>Connect</T>}
            </Button>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost-muted"
            onClick={() => setIsExpanded((open) => !open)}
            aria-expanded={isExpanded}
            aria-label={gt`Toggle ${{ tracker: tracker.displayName }} details`}
          >
            <ChevronDownIcon
              className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
            />
          </Button>
        </div>
      </div>
      <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
        <CollapsibleContent keepMounted>
          <fieldset disabled={!canEdit || busy} className="contents">
            <div className="flex flex-col gap-3 px-3 pb-4 pt-1 sm:px-4">
              {showConnectForm ? (
                <QuickConnectForm
                  tracker={tracker}
                  inputId={inputId}
                  drafts={drafts}
                  onDraftsChange={setDrafts}
                  busy={busy}
                  failure={failure && !failure.adding ? failure.text : null}
                  submitLabel={replacingKey ? gt`Update key` : gt`Connect`}
                  onSubmit={(token) => submit(token)}
                  {...(replacingKey ? { onCancel: () => setReplacingKey(false) } : {})}
                />
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <CheckCircle2Icon className="size-4 shrink-0 text-success" />
                    <div className="min-w-0">
                      <span className="font-medium text-foreground">
                        <T>
                          Connected as <Var>{tracker.account}</Var>
                        </T>
                      </span>
                      {tracker.scopes.length > 0 ? (
                        <span className="ms-1.5 text-muted-foreground">
                          ·{" "}
                          {gt`${plural(
                            { count: tracker.scopes.length },
                            {
                              one: part`${{ count: tracker.scopes.length }} ${{ scope: tracker.scopeNoun }}`,
                              other: part`${{ count: tracker.scopes.length }} ${{ scope: tracker.scopeNoun }}s`,
                            },
                          )}`}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setReplacingKey(true)}
                    >
                      <KeyRoundIcon className="size-3" />
                      <T>Change key</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-destructive"
                      onClick={() => void submit(null)}
                    >
                      <UnplugIcon className="size-3" />
                      <T>Disconnect</T>
                    </Button>
                  </div>
                </div>
              )}

              {usable ? (
                <ProjectBindings
                  environmentId={environmentId}
                  tracker={tracker}
                  bindings={bindings}
                  refreshing={refreshing}
                  refreshFailed={refreshFailed}
                />
              ) : null}
              {canAddAccount ? (
                <AddAccountRow
                  tracker={tracker}
                  busy={busy}
                  failure={failure?.adding ? failure.text : null}
                  onAdd={(token, values) => submit(token, values, true)}
                />
              ) : null}
            </div>
          </fieldset>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

function ProjectBindings({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const bind = useAtomCommand(issueTrackerEnvironment.bindProject, {
    label: `bind project to ${tracker.displayName}`,
  });
  const [picks, setPicks] = useState<Partial<Record<ProjectId, ReadonlyArray<string>>>>({});
  const [saving, setSaving] = useState(false);
  const held = Object.values(picks).some((scopes) => scopes !== undefined);
  if (held && !saving && !refreshing && !refreshFailed) setPicks({});
  const busy = saving || (held && refreshing);
  const bound = (projectId: ProjectId) =>
    picks[projectId] ?? boundIssueTrackerScopes(tracker, bindings[projectId]);
  if (projects.length === 0 || !hasIssueTrackerTeams(tracker, bindings)) return null;

  const change = async (projectId: ProjectId, scopes: ReadonlyArray<string>) => {
    if (busy) return;
    const binding = issueTrackerBindingFor(tracker, bound(projectId), scopes);
    const before = picks[projectId];
    setSaving(true);
    setPicks((current) => ({
      ...current,
      [projectId]: boundIssueTrackerScopes(tracker, binding ?? undefined),
    }));
    const result = await bind({
      environmentId,
      input: issueTrackerBindInput(projectId, tracker, binding),
    });
    if (result._tag !== "Success") setPicks((current) => ({ ...current, [projectId]: before }));
    setSaving(false);
  };

  return (
    <div className="flex flex-col divide-y divide-border/50 rounded-lg border border-border/60 bg-background/40">
      <div className="px-3 py-2">
        <div className="text-xs font-medium text-foreground">
          <T>Project bindings</T>
        </div>
        <p className="mt-0.5 text-2xs text-muted-foreground">
          {gt`Map each project to one or more ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s for the board and AI tools.`}
        </p>
      </div>
      {projects.map((project) => {
        const value = bound(project.id);
        const options = issueTrackerScopeOptions(tracker, value);
        return (
          <div
            key={project.id}
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
          >
            <span className="truncate text-xs font-medium text-foreground">{project.title}</span>
            <Select
              multiple
              value={[...value]}
              disabled={busy}
              onValueChange={(next) => void change(project.id, next)}
            >
              <SelectTrigger
                aria-label={gt`${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }} for ${{ project: project.title }}`}
                className="w-full sm:w-56"
                size="sm"
              >
                <SelectValue>
                  {value.length === 0
                    ? gt`Not bound`
                    : value
                        .map(
                          (key) => tracker.scopes.find((scope) => scope.key === key)?.name ?? key,
                        )
                        .join(", ")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {options.map((scope) => (
                  <SelectItem
                    key={scope.key}
                    value={scope.key}
                    disabled={!scope.addable}
                    data-selected={undefined}
                  >
                    <span className="flex items-center gap-2">
                      <CheckboxMark checked={value.includes(scope.key)} />
                      {scope.name} ({scope.key})
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        );
      })}
    </div>
  );
}

function AddAccountRow({
  tracker,
  busy,
  failure,
  onAdd,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly busy: boolean;
  readonly failure: string | null;
  readonly onAdd: (token: string, values: Readonly<Record<string, string>>) => Promise<boolean>;
}) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const inputId = `issue-tracker-${tracker.tracker}-add-account`;
  if (!adding) {
    return (
      <div className="flex items-center justify-between gap-2 px-1 pt-1">
        <span className="text-2xs text-muted-foreground">
          {gt`Need another ${{ tracker: tracker.displayName }} workspace?`}
        </span>
        <Button type="button" size="xs" variant="outline" onClick={() => setAdding(true)}>
          <PlusIcon className="size-3.5" />
          <T>Add account</T>
        </Button>
      </div>
    );
  }
  return (
    <QuickConnectForm
      tracker={tracker}
      inputId={inputId}
      drafts={values}
      onDraftsChange={setValues}
      busy={busy}
      failure={failure}
      submitLabel={gt`Add account`}
      onCancel={() => {
        setAdding(false);
        setValues({});
      }}
      onSubmit={async (token) => {
        const added = await onAdd(token, values);
        if (added) {
          setAdding(false);
          setValues({});
        }
        return added;
      }}
    />
  );
}
