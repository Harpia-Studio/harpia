import type { WakaTimeRelayProject } from "@harpia/contracts";

export const DEFAULT_WAKATIME_API_URL = "https://api.wakatime.com/api/v1";

/**
 * Validates and normalizes a WakaTime or self-hosted Wakapi API base URL.
 * Rejects non-HTTP(S) schemes and embedded credentials so tokens never travel in URLs.
 */
export function normalizeWakaTimeApiUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Deterministically picks the active Relay project for the current time slice using
 * weighted round-robin buckets of `rotationMinutes` each.
 */
export function selectRelayProject(
  projects: ReadonlyArray<WakaTimeRelayProject>,
  rotationMinutes: number,
  nowMs: number,
): WakaTimeRelayProject | null {
  const enabled = projects.filter((project) => project.enabled && project.weight > 0);
  if (enabled.length === 0) {
    return null;
  }
  const totalWeight = enabled.reduce((sum, project) => sum + Math.max(1, project.weight), 0);
  if (totalWeight <= 0) {
    return enabled[0] ?? null;
  }
  const safeMinutes = Math.max(1, Math.trunc(rotationMinutes));
  const bucketIndex = Math.floor(Math.max(0, nowMs) / (safeMinutes * 60_000));
  let slot = bucketIndex % totalWeight;
  for (const project of enabled) {
    const weight = Math.max(1, project.weight);
    if (slot < weight) {
      return project;
    }
    slot -= weight;
  }
  return enabled[enabled.length - 1] ?? null;
}

/** Formats seconds into a compact WakaTime-style status bar duration (e.g. `2h 14m`). */
export function formatCodingDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const totalMinutes = Math.floor(safeSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

/** Encodes a UTF-8 string to Base64 without Node-only imports. */
export function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export interface WakaTimeActiveProjectContext {
  readonly project: string;
  readonly workspaceProject?: string | null;
}

export interface WakaTimePriorityEvaluation {
  readonly winningTier: number | null;
  readonly activePriorityRule: string | null;
  readonly activeProjects: ReadonlyArray<string>;
  readonly suppressedProjects: ReadonlyArray<string>;
}

/** Normalizes ordered priority rules, trimming whitespace and deduplicating case-insensitively. */
export function normalizePriorityProjects(rules: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const raw of rules) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized;
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Matches a priority rule (exact name or `*` wildcard, case-insensitive) against a heartbeat's
 * resolved repo name and optional parent workspace folder name (e.g. `bidchex-repos`).
 */
export function matchesPriorityRule(
  rule: string,
  candidates: ReadonlyArray<string | null | undefined>,
): boolean {
  const trimmedRule = rule.trim();
  if (trimmedRule.length === 0) return false;
  const matcher = trimmedRule.includes("*") ? wildcardToRegExp(trimmedRule) : null;
  const lowerRule = trimmedRule.toLowerCase();

  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (!value) continue;
    if (matcher ? matcher.test(value) : value.toLowerCase() === lowerRule) {
      return true;
    }
  }
  return false;
}

/** Returns the highest-priority (lowest index) rule matching any candidate, or `null`. */
export function resolvePriorityTier(
  rules: ReadonlyArray<string>,
  candidates: ReadonlyArray<string | null | undefined>,
): { readonly tier: number; readonly rule: string } | null {
  for (let idx = 0; idx < rules.length; idx += 1) {
    const rule = rules[idx]!;
    if (matchesPriorityRule(rule, candidates)) {
      return { tier: idx, rule };
    }
  }
  return null;
}

/**
 * Evaluates active project contexts against ordered priority rules.
 * When any active context matches a rule, only contexts in the highest active tier emit
 * heartbeats; all lower-tier / unmatched contexts are suppressed until that tier closes.
 */
export function evaluateActivePriority(
  rules: ReadonlyArray<string>,
  contexts: ReadonlyArray<WakaTimeActiveProjectContext>,
): WakaTimePriorityEvaluation {
  const cleanContexts = contexts.filter((ctx) => ctx.project.trim().length > 0);
  if (cleanContexts.length === 0) {
    return {
      winningTier: null,
      activePriorityRule: null,
      activeProjects: [],
      suppressedProjects: [],
    };
  }

  let winningTier: number | null = null;
  let activePriorityRule: string | null = null;

  const tiered = cleanContexts.map((ctx) => {
    const match = resolvePriorityTier(rules, [ctx.project, ctx.workspaceProject]);
    if (match !== null && (winningTier === null || match.tier < winningTier)) {
      winningTier = match.tier;
      activePriorityRule = match.rule;
    }
    return { project: ctx.project.trim(), tier: match?.tier ?? null };
  });

  if (winningTier === null) {
    return {
      winningTier: null,
      activePriorityRule: null,
      activeProjects: [...new Set(tiered.map((item) => item.project))],
      suppressedProjects: [],
    };
  }

  const allowed = new Set<string>();
  const suppressed = new Set<string>();
  for (const item of tiered) {
    if (item.tier === winningTier) {
      allowed.add(item.project);
    } else {
      suppressed.add(item.project);
    }
  }
  for (const project of allowed) {
    suppressed.delete(project);
  }

  return {
    winningTier,
    activePriorityRule,
    activeProjects: [...allowed],
    suppressedProjects: [...suppressed],
  };
}
