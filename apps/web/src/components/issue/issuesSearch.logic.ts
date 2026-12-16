import { pullRequestFilterProjects } from "@harpia/client-runtime/pull-request-project-filter";
import { issueTrackerBindings } from "@harpia/client-runtime/state/issue-trackers";
import type { EnvironmentProject } from "@harpia/client-runtime/state/models";
import {
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  IssueTrackerAccountId,
  type EnvironmentId,
  type IssueListInput,
  type IssueTrackerConnectionList,
  type IssueTrackerKind,
  type ProjectId,
} from "@harpia/contracts";
import type { IssueListTarget } from "@harpia/client-runtime/state/issues";

import { boundIssueFilterText } from "./issueListPreferences";
import type { IssuesSearch } from "./IssuesPage";

/**
 * URL/preference sentinel for a standalone tracker's first account (`accountId: null` on wire).
 * Cannot collide with any `IssueTrackerAccountId`, which must start with `[a-z0-9]`.
 */
export const PRIMARY_TRACKER_ACCOUNT = "_primary";

const ISSUE_TRACKER_ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export interface ConnectedTrackerWorkspace {
  readonly tracker: IssueTrackerKind;
  readonly displayName: string;
  readonly host: string;
  readonly accountParam: string;
  readonly accountId: IssueTrackerAccountId | undefined;
  readonly workspace: string | null;
  readonly account: string | null;
  readonly label: string;
  readonly linkedProjectCount: number;
}

export function accountParamFor(accountId: IssueTrackerAccountId | undefined): string {
  return accountId ?? PRIMARY_TRACKER_ACCOUNT;
}

export function resolveAccountFilter(
  account: string | undefined,
): IssueTrackerAccountId | null | undefined {
  if (!account) return undefined;
  if (account === PRIMARY_TRACKER_ACCOUNT) return null;
  return ISSUE_TRACKER_ACCOUNT_ID_PATTERN.test(account)
    ? IssueTrackerAccountId.make(account)
    : undefined;
}

export function encodeTrackerFilterValue(
  host: string | undefined,
  account: string | undefined,
): string {
  if (!host) return "";
  return account ? `${host}\u0000${account}` : host;
}

export function decodeTrackerFilterValue(value: string): {
  readonly host: string | undefined;
  readonly account: string | undefined;
} {
  if (!value) return { host: undefined, account: undefined };
  const sep = value.indexOf("\u0000");
  if (sep === -1) return { host: value, account: undefined };
  const host = value.slice(0, sep) || undefined;
  const account = value.slice(sep + 1) || undefined;
  return { host, account: host ? account : undefined };
}

export function connectedTrackerWorkspaces(
  connections: ReadonlyArray<readonly [EnvironmentId, IssueTrackerConnectionList]>,
): ReadonlyArray<ConnectedTrackerWorkspace> {
  const byKey = new Map<string, ConnectedTrackerWorkspace>();
  for (const [, list] of connections) {
    const bindings = Object.values(issueTrackerBindings(list));
    const allAccounts = [...list.trackers, ...(list.accounts ?? [])];
    for (const conn of allAccounts) {
      if (!conn.connected || conn.account === null) continue;
      const accountParam = accountParamFor(conn.accountId);
      const key = `${conn.tracker}\u0000${conn.host.toLowerCase()}\u0000${accountParam}`;
      const linked = bindings.filter(
        (binding) => binding.tracker === conn.tracker && binding.accountId === conn.accountId,
      ).length;
      const existing = byKey.get(key);
      if (existing === undefined) {
        const workspace = conn.workspace ?? null;
        byKey.set(key, {
          tracker: conn.tracker,
          displayName: conn.displayName,
          host: conn.host,
          accountParam,
          accountId: conn.accountId,
          workspace,
          account: conn.account,
          label: workspace ?? conn.account ?? conn.displayName,
          linkedProjectCount: linked,
        });
      } else {
        const workspace = existing.workspace ?? conn.workspace ?? null;
        const account = existing.account ?? conn.account;
        byKey.set(key, {
          ...existing,
          workspace,
          account,
          label: workspace ?? account ?? existing.displayName,
          linkedProjectCount: existing.linkedProjectCount + linked,
        });
      }
    }
  }
  return [...byKey.values()];
}

export function multiAccountTrackerWorkspaces(
  workspaces: ReadonlyArray<ConnectedTrackerWorkspace>,
): ReadonlyArray<ConnectedTrackerWorkspace> {
  const countsByHost = new Map<string, number>();
  for (const ws of workspaces) {
    const key = ws.host.toLowerCase();
    countsByHost.set(key, (countsByHost.get(key) ?? 0) + 1);
  }
  return workspaces.filter((ws) => (countsByHost.get(ws.host.toLowerCase()) ?? 0) > 1);
}

// The router reads a bare `key=42` as a number.
const bounded = (value: unknown): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed ? boundIssueFilterText(trimmed) || undefined : undefined;
};

const labels = (raw: unknown): ReadonlyArray<string> | undefined => {
  const names = (Array.isArray(raw) ? raw : [raw]).flatMap((name) => bounded(name) ?? []);
  return names.length === 0 ? undefined : names.slice(0, 20);
};

const projectPairs = (raw: unknown): IssuesSearch["hideProjects"] => {
  const pairs = (Array.isArray(raw) ? raw : []).flatMap((pair) => {
    const environmentId = Array.isArray(pair) ? bounded(pair[0]) : undefined;
    const projectId = Array.isArray(pair) ? bounded(pair[1]) : undefined;
    return environmentId && projectId
      ? [[environmentId as EnvironmentId, projectId as ProjectId] as const]
      : [];
  });
  return pairs.length === 0 ? undefined : pairs.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);
};

// Every optional key is an own key, even when undefined: the router lays these over the parent
// route's unvalidated search, where a key left out would keep its raw value.
export const issuesSearchFromUrl = (raw: Record<string, unknown>): IssuesSearch => ({
  who:
    raw.who === "assigned" || raw.who === "authored" || raw.who === "mentioned" ? raw.who : "all",
  status: raw.status === "closed" || raw.status === "all" ? raw.status : "open",
  hideProjects: projectPairs(raw.hideProjects),
  host: bounded(raw.host),
  account: bounded(raw.host) ? bounded(raw.account) : undefined,
  q: bounded(raw.q),
  label: labels(raw.label),
  assignee: bounded(raw.assignee),
  order: raw.order === "created" ? "created" : undefined,
  selectedEnvironmentId: bounded(raw.selectedEnvironmentId) as EnvironmentId | undefined,
  selectedProjectId: bounded(raw.selectedProjectId) as ProjectId | undefined,
  selectedHost: bounded(raw.selectedHost),
  tracker: bounded(raw.tracker),
  scope: bounded(raw.scope),
  key: bounded(raw.key),
});

/**
 * One choice per project: projects on one repository can read different Linear teams. Scratch
 * projects stay, since Settings can bind one to a Linear team.
 */
export const issueFilterProjects = (
  projects: ReadonlyArray<EnvironmentProject>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
) =>
  pullRequestFilterProjects(
    projects.map((project) => ({ ...project, repositoryIdentity: null })),
    environmentLabels,
  );

/** The same key as `pullRequestProjectKey`. */
const projectKey = (project: { readonly id: ProjectId; readonly environmentId: EnvironmentId }) =>
  JSON.stringify([project.environmentId, project.id]);

export const issueProjectKeys = (pairs: IssuesSearch["hideProjects"]): ReadonlySet<string> =>
  new Set((pairs ?? []).map((pair) => JSON.stringify(pair)));

/**
 * Each environment leaves out its hidden projects, named from the saved pairs so a listing sent
 * before the project list loads still leaves them out. One with every project hidden is not read.
 * Rows past the request limit are hidden on the client.
 */
export function issueListTargets(
  environmentIds: ReadonlyArray<EnvironmentId>,
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly environmentId: EnvironmentId }>,
  hidden: IssuesSearch["hideProjects"],
  input: IssueListInput,
): ReadonlyArray<IssueListTarget> {
  const keys = issueProjectKeys(hidden);
  return environmentIds.flatMap((environmentId) => {
    const own = projects.filter((project) => project.environmentId === environmentId);
    if (own.length > 0 && own.every((project) => keys.has(projectKey(project)))) return [];
    const excludeProjectIds = (
      own.length > 0
        ? own.filter((project) => keys.has(projectKey(project))).map((project) => project.id)
        : (hidden ?? [])
            .filter(([environment]) => environment === environmentId)
            .map(([, projectId]) => projectId)
    ).slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);
    return [
      {
        environmentId,
        input: excludeProjectIds.length ? { ...input, excludeProjectIds } : input,
      },
    ];
  });
}
