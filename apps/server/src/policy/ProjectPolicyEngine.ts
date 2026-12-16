import type {
  PeerGuardConfig,
  PolicyActionKind,
  PolicyActor,
  PolicyDecision,
  PolicyRule,
} from "@harpia/contracts";

export const BUILTIN_PROTECTED_SETTING_PREFIXES: readonly string[] = [
  "policy.",
  "vault.",
  "security.",
  "worktreeIsolation",
  "worktreeCleanup",
  "worktreeOnMerge",
];

export const DEFAULT_PEER_GUARD_CONFIG: PeerGuardConfig = {
  enabled: true,
  blockPrivilegeEscalation: true,
  blockDestructiveGitDelegation: true,
  requireApprovalForRemotePeer: true,
  protectedSettingPrefixes: [...BUILTIN_PROTECTED_SETTING_PREFIXES],
};

export interface PolicyEvaluationContext {
  readonly actionKind: PolicyActionKind;
  readonly target: string;
  readonly detail?: string | undefined;
  readonly projectId?: string | undefined;
  readonly actor: PolicyActor;
  readonly callerRuntimeMode?: string | undefined;
  readonly requestedRuntimeMode?: string | undefined;
  readonly isRemotePeer?: boolean | undefined;
  readonly isPrimaryCheckout?: boolean | undefined;
  readonly currentBranch?: string | null | undefined;
}

export interface PolicyEngineDecision {
  readonly decision: PolicyDecision;
  readonly matchedRuleId: string | null;
  readonly matchedRuleName: string | null;
  readonly reason: string;
}

const DECISION_RANK: Readonly<Record<PolicyDecision, number>> = {
  deny: 3,
  ask: 2,
  allow: 1,
};

/**
 * Linear-time glob matcher supporting `*` and `?` wildcards without regular
 * expression compilation, preventing ReDoS on user-supplied patterns.
 */
function matchWildcard(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = t;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      t = matchIdx;
    } else {
      return false;
    }
  }

  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }

  return p === pattern.length;
}

export function matchesPolicyPattern(rawPattern: string, rawTarget: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  const target = rawTarget.trim().toLowerCase();
  if (pattern.length === 0 || target.length === 0) {
    return false;
  }
  if (pattern === "*") {
    return true;
  }
  if (pattern.startsWith("contains:")) {
    const needle = pattern.slice("contains:".length).trim();
    return needle.length > 0 && target.includes(needle);
  }
  if (pattern.includes("*") || pattern.includes("?")) {
    return matchWildcard(pattern, target);
  }
  return (
    target === pattern ||
    target.startsWith(`${pattern}/`) ||
    target.startsWith(`${pattern} `) ||
    target.startsWith(`${pattern}.`)
  );
}

const DESTRUCTIVE_DELEGATION_SNIPPETS: readonly string[] = [
  "git push --force",
  "git push -f",
  "git push --force-with-lease",
  "git reset --hard",
  "git clean -f",
  "git branch -d main",
  "git branch -d master",
  "--no-verify",
  "rm -rf /",
];

function detectDestructiveDelegation(target: string, detail?: string): string | null {
  const rawCombined = `${target} ${detail ?? ""}`.replace(/\s+/g, " ").trim();
  const combined = rawCombined.toLowerCase();

  // Detect non-contiguous force flags on `git push` (e.g. `git push origin main -f`).
  if (combined.includes("git push ")) {
    const pushSegment = combined.slice(combined.indexOf("git push "));
    if (
      pushSegment.includes("--force-with-lease") ||
      pushSegment.includes("--force") ||
      /\s-f(?:\s|$)/.test(pushSegment) ||
      /\s\+[a-z0-9._/-]+/.test(pushSegment)
    ) {
      return "git push --force";
    }
  }

  for (const snippet of DESTRUCTIVE_DELEGATION_SNIPPETS) {
    // Match `git branch -D` specifically (case-insensitive check covers `-d`/`-D`, so require force flag for branch delete).
    if (snippet === "git branch -d main" || snippet === "git branch -d master") {
      const branchName = snippet.endsWith("main") ? "main" : "master";
      if (rawCombined.includes(`git branch -D ${branchName}`)) {
        return `git branch -D ${branchName}`;
      }
      continue;
    }
    if (combined.includes(snippet)) {
      return snippet;
    }
  }
  return null;
}

const UNMANAGED_WORKTREE_ADD_RE =
  /(?:^|[\s;|&(/\\])git(?:\.exe)?(?:\s+(?:(?:-[Cc]|--git-dir|--work-tree|--namespace|--config-env|--super-prefix)(?:=\S+|\s+(?:"[^"]*"|'[^']*'|[^\s"']+))|--no-pager|--paginate|-p|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks))*\s+worktree\s+add(?:\s|$|[;|&)])/i;

export function detectUnmanagedWorktreeAdd(target: string, detail?: string): boolean {
  const combined = detail ? `${target} ${detail}` : target;
  return UNMANAGED_WORKTREE_ADD_RE.test(combined);
}

function matchesProtectedSettingPrefix(target: string, prefixes: readonly string[]): string | null {
  const normalizedTarget = target.trim().toLowerCase();
  for (const prefix of prefixes) {
    const normalizedPrefix = prefix.trim().toLowerCase();
    if (normalizedPrefix.length === 0) {
      continue;
    }
    if (normalizedPrefix.endsWith(".")) {
      if (
        normalizedTarget.startsWith(normalizedPrefix) ||
        normalizedTarget.includes(`.${normalizedPrefix}`)
      ) {
        return prefix;
      }
      continue;
    }
    if (
      normalizedTarget === normalizedPrefix ||
      normalizedTarget.startsWith(`${normalizedPrefix}.`) ||
      normalizedTarget.endsWith(`.${normalizedPrefix}`) ||
      normalizedTarget.includes(`.${normalizedPrefix}.`)
    ) {
      return prefix;
    }
  }
  return null;
}

function compareRulePrecedence(left: PolicyRule, right: PolicyRule): number {
  if (right.priority !== left.priority) {
    return right.priority - left.priority;
  }
  const leftScopeRank = left.scope === "project" ? 1 : 0;
  const rightScopeRank = right.scope === "project" ? 1 : 0;
  if (rightScopeRank !== leftScopeRank) {
    return rightScopeRank - leftScopeRank;
  }
  return DECISION_RANK[right.decision] - DECISION_RANK[left.decision];
}

export function evaluateProjectPolicy(input: {
  readonly rules: readonly PolicyRule[];
  readonly peerGuard: PeerGuardConfig;
  readonly context: PolicyEvaluationContext;
}): PolicyEngineDecision {
  const { rules, peerGuard, context } = input;

  const matchedRules = rules
    .filter((rule) => {
      if (!rule.enabled || rule.actionKind !== context.actionKind) {
        return false;
      }
      if (rule.scope === "project") {
        if (context.projectId === undefined || rule.scopeKey !== context.projectId) {
          return false;
        }
      }
      return matchesPolicyPattern(rule.pattern, context.target);
    })
    .toSorted(compareRulePrecedence);

  // Explicit user deny rules always take precedence over built-in ask prompts.
  const topMatchedRule = matchedRules[0];
  if (topMatchedRule?.decision === "deny") {
    return {
      decision: "deny",
      matchedRuleId: topMatchedRule.id,
      matchedRuleName: topMatchedRule.name,
      reason:
        topMatchedRule.reason?.trim() ||
        `Blocked by policy rule "${topMatchedRule.name}" (${topMatchedRule.pattern}).`,
    };
  }

  if (context.actionKind === "peer_message") {
    if (topMatchedRule !== undefined) {
      return {
        decision: topMatchedRule.decision,
        matchedRuleId: topMatchedRule.id,
        matchedRuleName: topMatchedRule.name,
        reason:
          topMatchedRule.reason?.trim() ||
          `Matched policy rule "${topMatchedRule.name}" (${topMatchedRule.decision}).`,
      };
    }
    return {
      decision: "allow",
      matchedRuleId: null,
      matchedRuleName: null,
      reason: "No matching peer_message policy rule; allowed by default.",
    };
  }

  // Built-in Critical Settings Guard: non-user actors cannot mutate protected settings silently.
  if (context.actionKind === "critical_setting" && context.actor !== "user") {
    const prefixes = Array.from(
      new Set([...BUILTIN_PROTECTED_SETTING_PREFIXES, ...peerGuard.protectedSettingPrefixes]),
    );
    const matchedPrefix = matchesProtectedSettingPrefix(context.target, prefixes);
    if (matchedPrefix !== null) {
      return {
        decision: "ask",
        matchedRuleId: "builtin:critical-setting",
        matchedRuleName: "Critical Settings Guard",
        reason: `Changes to protected setting "${context.target}" (prefix "${matchedPrefix}") require explicit user approval.`,
      };
    }
  }

  // Built-in Worktree Guard: block raw `git worktree add` so worktrees stay managed by Harpia.
  if (
    context.actor !== "user" &&
    (context.actionKind === "shell_exec" ||
      context.actionKind === "git_mutation" ||
      context.actionKind === "peer_delegation") &&
    detectUnmanagedWorktreeAdd(context.target, context.detail)
  ) {
    return {
      decision: "deny",
      matchedRuleId: "builtin:unmanaged-worktree-add",
      matchedRuleName: "Worktree Guard: Unmanaged Worktree Add",
      reason:
        'Blocked raw "git worktree add" command. Use harpia_worktree_handoff, harpia_worktree_add_repo, or harpia_thread_launch to create managed worktrees.',
    };
  }

  // Built-in Worktree Guard: prevent non-user mutations directly on the primary checkout.
  if (
    context.actor !== "user" &&
    (context.actionKind === "file_write" || context.actionKind === "git_mutation") &&
    context.isPrimaryCheckout === true
  ) {
    const branchLabel =
      context.currentBranch && context.currentBranch.trim().length > 0
        ? ` (branch "${context.currentBranch.trim()}")`
        : "";
    return {
      decision: "deny",
      matchedRuleId: "builtin:main-checkout-mutation",
      matchedRuleName: "Worktree Guard: Primary Checkout Mutation",
      reason: `Blocked ${context.actionKind} on the primary checkout${branchLabel}. Move work into an isolated worktree using harpia_worktree_handoff, harpia_worktree_add_repo, or harpia_thread_launch.`,
    };
  }

  // Built-in Peer Guard: prevents privilege escalation, destructive git delegation, and unapproved remote peer runs.
  if (peerGuard.enabled && context.actionKind === "peer_delegation") {
    if (
      peerGuard.blockPrivilegeEscalation &&
      context.requestedRuntimeMode === "full-access" &&
      context.callerRuntimeMode !== undefined &&
      context.callerRuntimeMode !== "full-access"
    ) {
      return {
        decision: "deny",
        matchedRuleId: "builtin:peer-privilege-escalation",
        matchedRuleName: "Peer Guard: Privilege Escalation",
        reason: `Blocked delegation requesting "full-access" from caller running in "${context.callerRuntimeMode}".`,
      };
    }

    if (peerGuard.blockDestructiveGitDelegation) {
      const destructiveHit = detectDestructiveDelegation(context.target, context.detail);
      if (destructiveHit !== null) {
        return {
          decision: "deny",
          matchedRuleId: "builtin:peer-destructive-git",
          matchedRuleName: "Peer Guard: Destructive Git",
          reason: `Blocked delegated task containing destructive command pattern "${destructiveHit}".`,
        };
      }
    }

    if (peerGuard.requireApprovalForRemotePeer && context.isRemotePeer === true) {
      return {
        decision: "ask",
        matchedRuleId: "builtin:peer-remote-approval",
        matchedRuleName: "Peer Guard: Remote Peer",
        reason: "Delegating to a remote linked environment requires explicit approval.",
      };
    }
  }

  if (topMatchedRule !== undefined) {
    return {
      decision: topMatchedRule.decision,
      matchedRuleId: topMatchedRule.id,
      matchedRuleName: topMatchedRule.name,
      reason:
        topMatchedRule.reason?.trim() ||
        `Matched policy rule "${topMatchedRule.name}" (${topMatchedRule.decision}).`,
    };
  }

  return {
    decision: "allow",
    matchedRuleId: null,
    matchedRuleName: null,
    reason: "No matching policy rule; allowed by default.",
  };
}
