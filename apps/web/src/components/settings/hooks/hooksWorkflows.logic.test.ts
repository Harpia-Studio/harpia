import type {
  AgentWorkflowSummary,
  AntigravityHookGroupSummary,
  HookCommandEntry,
} from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  antigravityEventUsesMatcher,
  collectDistinctEvents,
  filterHooks,
  filterWorkflows,
  formatBytes,
  groupAntigravityHooks,
  groupClaudeHooks,
  isValidAntigravityGroupName,
  isValidEventName,
  isValidWorkflowFilename,
  parseMultilineArgs,
  summarizeEvents,
} from "./hooksWorkflows.logic";

const SAMPLE_GROUPS: readonly AntigravityHookGroupSummary[] = [
  {
    name: "orca-file-protection",
    enabled: true,
    origin: "system",
    systemSource: "orca",
    eventCount: 1,
    hookCount: 1,
    events: ["PreToolUse"],
  },
  {
    name: "gardening",
    enabled: true,
    origin: "user",
    systemSource: null,
    eventCount: 2,
    hookCount: 2,
    events: ["PreToolUse", "Stop"],
  },
];

const SAMPLE_HOOKS: readonly HookCommandEntry[] = [
  {
    id: "antigravity:orca-file-protection:PreToolUse:0:0",
    harness: "antigravity",
    groupName: "orca-file-protection",
    enabled: true,
    event: "PreToolUse",
    format: "matcher_wrapper",
    matcher: "*",
    command: "orca-file-protection-guard.mjs",
    args: [],
    timeout: 5,
    onFailure: null,
    conditionIf: null,
    entryIndex: 0,
    subHookIndex: 0,
    origin: "system",
    systemSource: "orca",
  },
  {
    id: "antigravity:gardening:Stop:0:direct",
    harness: "antigravity",
    groupName: "gardening",
    enabled: true,
    event: "Stop",
    format: "direct_command",
    matcher: null,
    command: "node verify-stop-gate.mjs --harness antigravity",
    args: [],
    timeout: 300,
    onFailure: null,
    conditionIf: null,
    entryIndex: 0,
    subHookIndex: null,
    origin: "user",
    systemSource: null,
  },
  {
    id: "claude:UserPromptSubmit:0:0",
    harness: "claude",
    groupName: null,
    enabled: true,
    event: "UserPromptSubmit",
    format: "matcher_wrapper",
    matcher: "",
    command: "node",
    args: ["workflow-trigger-hook.mjs", "--harness", "claude"],
    timeout: 10,
    onFailure: null,
    conditionIf: null,
    entryIndex: 0,
    subHookIndex: 0,
    origin: "user",
    systemSource: null,
  },
];

describe("hooksWorkflows.logic", () => {
  it("validates workflow filenames, Antigravity group names, and event names", () => {
    expect(isValidWorkflowFilename("review-3x.py")).toBe(true);
    expect(isValidWorkflowFilename("a_1.v2.py")).toBe(true);
    expect(isValidWorkflowFilename("../evil.py")).toBe(false);
    expect(isValidWorkflowFilename(".hidden.py")).toBe(false);
    expect(isValidWorkflowFilename("script.sh")).toBe(false);

    expect(isValidAntigravityGroupName("gardening")).toBe(true);
    expect(isValidAntigravityGroupName("bad group")).toBe(false);

    expect(isValidEventName("PreToolUse")).toBe(true);
    expect(isValidEventName("123bad")).toBe(false);

    expect(antigravityEventUsesMatcher("PreToolUse")).toBe(true);
    expect(antigravityEventUsesMatcher("PostToolUse")).toBe(true);
    expect(antigravityEventUsesMatcher("SessionStart")).toBe(false);
    expect(antigravityEventUsesMatcher("Stop")).toBe(false);
  });

  it("filters hooks by harness, event, system visibility, and search query", () => {
    const userOnly = filterHooks(SAMPLE_HOOKS, {
      harness: "all",
      event: "all",
      query: "",
      showSystem: false,
    });
    expect(userOnly.map((h) => h.id)).toEqual([
      "antigravity:gardening:Stop:0:direct",
      "claude:UserPromptSubmit:0:0",
    ]);

    const byArg = filterHooks(SAMPLE_HOOKS, {
      harness: "claude",
      event: "all",
      query: "workflow-trigger",
      showSystem: true,
    });
    expect(byArg).toHaveLength(1);
    expect(byArg[0]?.event).toBe("UserPromptSubmit");
  });

  it("groups Antigravity hooks with user groups sorted before system groups and groups Claude hooks by event", () => {
    const filtered = filterHooks(SAMPLE_HOOKS, {
      harness: "all",
      event: "all",
      query: "",
      showSystem: true,
    });
    const agyGroups = groupAntigravityHooks(SAMPLE_GROUPS, filtered, {
      harness: "all",
      event: "all",
      query: "",
      showSystem: true,
    });
    expect(agyGroups.map((g) => g.group.name)).toEqual(["gardening", "orca-file-protection"]);

    const claudeGroups = groupClaudeHooks(filtered);
    expect(claudeGroups.map((g) => g.event)).toEqual(["UserPromptSubmit"]);
    expect(collectDistinctEvents(SAMPLE_HOOKS)).toEqual(["PreToolUse", "Stop", "UserPromptSubmit"]);
  });

  it("formats bytes, parses multiline args, summarizes events, and filters workflows", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(parseMultilineArgs(" --harness \n\n claude \n")).toEqual(["--harness", "claude"]);
    expect(summarizeEvents(["PreToolUse", "Stop", "PreToolUse"])).toBe("PreToolUse, Stop");
    expect(
      summarizeEvents(["PreToolUse", "PostToolUse", "SessionStart", "PreInvocation", "Stop"], 3),
    ).toBe("PreToolUse, PostToolUse, SessionStart +2");

    const workflows: readonly AgentWorkflowSummary[] = [
      {
        name: "review-3x.py",
        path: "/home/u/.agents/workflows/review-3x.py",
        sizeBytes: 1200,
        updatedAt: "2026-12-16T00:00:00.000Z",
        description: "Three-round fresh-context High code review",
      },
      {
        name: "lint-check.py",
        path: "/home/u/.agents/workflows/lint-check.py",
        sizeBytes: 400,
        updatedAt: "2026-12-16T00:00:00.000Z",
        description: null,
      },
    ];
    expect(filterWorkflows(workflows, "review").map((w) => w.name)).toEqual(["review-3x.py"]);
    expect(filterWorkflows(workflows, "")).toHaveLength(2);
  });
});
