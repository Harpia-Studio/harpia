import type {
  AgentWorkflowSummary,
  AntigravityHookGroupSummary,
  HookCommandEntry,
  HookHarness,
} from "@harpia/contracts";

export const COMMON_ANTIGRAVITY_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PreInvocation",
  "PostInvocation",
  "SessionStart",
  "Stop",
] as const;

export const COMMON_CLAUDE_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "SessionStart",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
] as const;

export const ANTIGRAVITY_MATCHER_EVENTS = new Set<string>(["PreToolUse", "PostToolUse"]);

const WORKFLOW_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.py$/;
const ANTIGRAVITY_GROUP_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const EVENT_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function isValidWorkflowFilename(name: string): boolean {
  return WORKFLOW_FILENAME_RE.test(name.trim());
}

export function isValidAntigravityGroupName(name: string): boolean {
  return ANTIGRAVITY_GROUP_RE.test(name.trim());
}

export function isValidEventName(event: string): boolean {
  return EVENT_NAME_RE.test(event.trim());
}

export function antigravityEventUsesMatcher(event: string): boolean {
  return ANTIGRAVITY_MATCHER_EVENTS.has(event.trim());
}

export interface HooksFilterOptions {
  readonly harness: "all" | HookHarness;
  readonly event: string;
  readonly query: string;
  readonly showSystem: boolean;
}

export function filterHooks(
  hooks: readonly HookCommandEntry[],
  options: HooksFilterOptions,
): readonly HookCommandEntry[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  return hooks.filter((hook) => {
    if (options.harness !== "all" && hook.harness !== options.harness) return false;
    if (options.event !== "all" && hook.event !== options.event) return false;
    if (!options.showSystem && hook.origin === "system") return false;
    if (!normalizedQuery) return true;
    const haystack = [
      hook.groupName ?? "",
      hook.event,
      hook.matcher ?? "",
      hook.command,
      ...hook.args,
      hook.systemSource ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function collectDistinctEvents(hooks: readonly HookCommandEntry[]): readonly string[] {
  const events = new Set<string>();
  for (const hook of hooks) events.add(hook.event);
  return [...events].toSorted((a, b) => a.localeCompare(b));
}

export interface GroupedAntigravityHooks {
  readonly group: AntigravityHookGroupSummary;
  readonly hooks: readonly HookCommandEntry[];
}

export function groupAntigravityHooks(
  groups: readonly AntigravityHookGroupSummary[],
  filteredHooks: readonly HookCommandEntry[],
  options: HooksFilterOptions,
): readonly GroupedAntigravityHooks[] {
  if (options.harness === "claude") return [];
  const byGroup = new Map<string, HookCommandEntry[]>();
  for (const hook of filteredHooks) {
    if (hook.harness !== "antigravity" || hook.groupName === null) continue;
    const list = byGroup.get(hook.groupName);
    if (list) list.push(hook);
    else byGroup.set(hook.groupName, [hook]);
  }

  const normalizedQuery = options.query.trim().toLowerCase();
  const result: GroupedAntigravityHooks[] = [];
  for (const group of groups) {
    if (!options.showSystem && group.origin === "system") continue;
    const hooks = byGroup.get(group.name) ?? [];
    const nameMatches =
      normalizedQuery.length > 0 && group.name.toLowerCase().includes(normalizedQuery);
    if (
      hooks.length === 0 &&
      (options.event !== "all" || (normalizedQuery.length > 0 && !nameMatches))
    ) {
      continue;
    }
    result.push({ group, hooks });
  }
  return result.toSorted((a, b) => {
    if (a.group.origin !== b.group.origin) return a.group.origin === "user" ? -1 : 1;
    return a.group.name.localeCompare(b.group.name);
  });
}

export interface GroupedClaudeHooks {
  readonly event: string;
  readonly hooks: readonly HookCommandEntry[];
}

export function groupClaudeHooks(
  filteredHooks: readonly HookCommandEntry[],
): readonly GroupedClaudeHooks[] {
  const byEvent = new Map<string, HookCommandEntry[]>();
  for (const hook of filteredHooks) {
    if (hook.harness !== "claude") continue;
    const list = byEvent.get(hook.event);
    if (list) list.push(hook);
    else byEvent.set(hook.event, [hook]);
  }
  return [...byEvent.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([event, hooks]) => ({ event, hooks }));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseMultilineArgs(text: string): readonly string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function summarizeEvents(events: readonly string[], maxVisible = 3): string {
  const unique: string[] = [];
  for (const event of events) {
    if (!unique.includes(event)) unique.push(event);
  }
  if (unique.length === 0) return "";
  if (unique.length <= maxVisible) return unique.join(", ");
  return `${unique.slice(0, maxVisible).join(", ")} +${unique.length - maxVisible}`;
}

export function filterWorkflows(
  workflows: readonly AgentWorkflowSummary[],
  query: string,
): readonly AgentWorkflowSummary[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return workflows;
  return workflows.filter((wf) =>
    `${wf.name} ${wf.description ?? ""}`.toLowerCase().includes(normalized),
  );
}
