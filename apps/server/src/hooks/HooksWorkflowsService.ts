import {
  type AgentWorkflowDocument,
  type AgentWorkflowSummary,
  type AntigravityHookGroupSummary,
  type BuiltinGuardConfig,
  type BuiltinGuardHarnessState,
  type BuiltinGuardrailsStatus,
  type HarnessHooksSummary,
  type HookCommandEntry,
  type HookEntryFormat,
  type HookHarness,
  type HookOrigin,
  type HookSystemSource,
  type HooksWorkflowsDeleteHookInput,
  type HooksWorkflowsDeleteWorkflowInput,
  HooksWorkflowsError,
  type HooksWorkflowsReadWorkflowInput,
  type HooksWorkflowsSaveWorkflowInput,
  type HooksWorkflowsSnapshot,
  type HooksWorkflowsSyncBuiltinGuardsInput,
  type HooksWorkflowsToggleAntigravityGroupInput,
  type HooksWorkflowsUpsertHookInput,
} from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import { writeFileStringAtomically } from "@harpia/shared/atomicWrite";
import { fromJsonStringPretty, fromLenientJson } from "@harpia/shared/schemaJson";
import { resolveSymlinkTarget } from "@harpia/shared/symlink";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import {
  DEFAULT_BUILTIN_GUARD_CONFIG,
  HARPIA_ANTIGRAVITY_GUARD_GROUP,
  HARPIA_ENV_KEYS_FILENAME,
  HARPIA_ENV_KEYS_SOURCE,
  HARPIA_GUARD_CONFIG_FILENAME,
  HARPIA_GUARD_RUNNER_FILENAME,
  HARPIA_GUARD_RUNNER_SOURCE,
} from "./builtinGuardRunnerSource.ts";

const MAX_WORKFLOW_BYTES = 512 * 1024;
const WORKFLOW_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.py$/;
const ANTIGRAVITY_GROUP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const EVENT_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const ANTIGRAVITY_MATCHER_EVENTS = new Set(["PreToolUse", "PostToolUse"]);
const NON_EVENT_GROUP_KEYS = new Set(["enabled"]);

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeJsonRecord = Schema.decodeUnknownEffect(fromLenientJson(JsonRecordSchema));
const encodeJsonRecordPretty = Schema.encodeEffect(fromJsonStringPretty(JsonRecordSchema));

const hooksWorkflowsHomeConfig = Config.option(Config.String("HARPIA_HOOKS_WORKFLOWS_HOME"));

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asOptionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function cloneObject(obj: JsonObject): JsonObject {
  return { ...obj };
}

function classifyCommandSystemSource(command: string): HookSystemSource | null {
  const normalized = command.replaceAll("\\", "/");
  if (
    normalized.includes("ORCA_AGENT_HOOK_PORT") ||
    normalized.includes(".orca/agent-hooks/") ||
    normalized.includes("orca-file-protection")
  ) {
    return "orca";
  }
  if (normalized.includes("ai-memory")) {
    return "ai-memory";
  }
  if (normalized.includes(".harpia/")) {
    return "harpia";
  }
  return null;
}

export function classifyAntigravityOrigin(
  groupName: string,
  commands: readonly string[],
): { readonly origin: HookOrigin; readonly systemSource: HookSystemSource | null } {
  const lower = groupName.toLowerCase();
  if (lower.startsWith("orca-")) {
    return { origin: "system", systemSource: "orca" };
  }
  if (lower === "ai-memory" || lower.startsWith("ai-memory-")) {
    return { origin: "system", systemSource: "ai-memory" };
  }
  if (lower.startsWith("harpia-")) {
    return { origin: "system", systemSource: "harpia" };
  }
  for (const command of commands) {
    const source = classifyCommandSystemSource(command);
    if (source !== null) {
      return { origin: "system", systemSource: source };
    }
  }
  return { origin: "user", systemSource: null };
}

export function classifyClaudeOrigin(
  command: string,
  args: readonly string[] = [],
): {
  readonly origin: HookOrigin;
  readonly systemSource: HookSystemSource | null;
} {
  for (const part of [command, ...args]) {
    const source = classifyCommandSystemSource(part);
    if (source !== null) {
      return { origin: "system", systemSource: source };
    }
  }
  return { origin: "user", systemSource: null };
}

export function validateWorkflowFilename(name: string): boolean {
  return WORKFLOW_FILENAME_RE.test(name);
}

export function extractWorkflowDescription(content: string): string | null {
  const normalized = content.replaceAll("\r\n", "\n");
  const docstringMatch = /^\s*(?:"""|''')([\s\S]*?)(?:"""|''')/.exec(normalized);
  if (docstringMatch?.[1]) {
    const firstLine = docstringMatch[1]
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstLine) return firstLine.slice(0, 180);
  }
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith("#!")) continue;
    if (line.startsWith("#")) {
      const cleaned = line.replace(/^#+\s*/, "").trim();
      if (cleaned.length > 0) return cleaned.slice(0, 180);
      continue;
    }
    break;
  }
  return null;
}

interface ParsedAntigravityGroup {
  readonly summary: AntigravityHookGroupSummary;
  readonly hooks: readonly HookCommandEntry[];
}

function parseAntigravityGroup(
  groupName: string,
  groupValue: unknown,
  enabled: boolean,
): ParsedAntigravityGroup | null {
  if (!isPlainObject(groupValue)) return null;
  const groupEnabled = groupValue.enabled === false ? false : enabled;
  const hooks: HookCommandEntry[] = [];
  const events: string[] = [];
  const allCommands: string[] = [];

  for (const [event, eventEntries] of Object.entries(groupValue)) {
    if (NON_EVENT_GROUP_KEYS.has(event) || !Array.isArray(eventEntries)) continue;
    events.push(event);
    for (let entryIndex = 0; entryIndex < eventEntries.length; entryIndex += 1) {
      const entry = eventEntries[entryIndex];
      if (!isPlainObject(entry)) continue;
      if (Array.isArray(entry.hooks)) {
        const matcher = typeof entry.matcher === "string" ? entry.matcher : null;
        for (let subIndex = 0; subIndex < entry.hooks.length; subIndex += 1) {
          const sub = entry.hooks[subIndex];
          if (!isPlainObject(sub) || typeof sub.command !== "string") continue;
          allCommands.push(sub.command);
          hooks.push({
            id: `antigravity:${groupName}:${event}:${entryIndex}:${subIndex}`,
            harness: "antigravity",
            groupName,
            enabled: groupEnabled,
            event,
            format: "matcher_wrapper",
            matcher,
            command: sub.command,
            args: [],
            timeout: asOptionalNumber(sub.timeout),
            onFailure: null,
            conditionIf: null,
            entryIndex,
            subHookIndex: subIndex,
            origin: "user",
            systemSource: null,
          });
        }
      } else if (typeof entry.command === "string") {
        allCommands.push(entry.command);
        hooks.push({
          id: `antigravity:${groupName}:${event}:${entryIndex}:direct`,
          harness: "antigravity",
          groupName,
          enabled: groupEnabled,
          event,
          format: "direct_command",
          matcher: null,
          command: entry.command,
          args: [],
          timeout: asOptionalNumber(entry.timeout),
          onFailure: null,
          conditionIf: null,
          entryIndex,
          subHookIndex: null,
          origin: "user",
          systemSource: null,
        });
      }
    }
  }

  const classification = classifyAntigravityOrigin(groupName, allCommands);
  const classifiedHooks = hooks.map((item) => ({
    ...item,
    origin: classification.origin,
    systemSource: classification.systemSource,
  }));

  return {
    summary: {
      name: groupName,
      enabled: groupEnabled,
      origin: classification.origin,
      systemSource: classification.systemSource,
      eventCount: events.length,
      hookCount: classifiedHooks.length,
      events,
    },
    hooks: classifiedHooks,
  };
}

function parseAntigravityDocuments(
  activeDoc: JsonObject,
  disabledDoc: JsonObject,
): {
  readonly groups: readonly AntigravityHookGroupSummary[];
  readonly hooks: readonly HookCommandEntry[];
} {
  const groups: AntigravityHookGroupSummary[] = [];
  const hooks: HookCommandEntry[] = [];
  const seenGroups = new Set<string>();

  for (const [groupName, groupValue] of Object.entries(activeDoc)) {
    const parsed = parseAntigravityGroup(groupName, groupValue, true);
    if (!parsed) continue;
    seenGroups.add(groupName);
    groups.push(parsed.summary);
    hooks.push(...parsed.hooks);
  }

  for (const [groupName, groupValue] of Object.entries(disabledDoc)) {
    if (seenGroups.has(groupName)) continue;
    const parsed = parseAntigravityGroup(groupName, groupValue, false);
    if (!parsed) continue;
    seenGroups.add(groupName);
    groups.push(parsed.summary);
    hooks.push(...parsed.hooks);
  }

  return { groups, hooks };
}

function parseClaudeSettingsHooks(settingsDoc: JsonObject): readonly HookCommandEntry[] {
  const hooksRoot = settingsDoc.hooks;
  if (!isPlainObject(hooksRoot)) return [];

  const entries: HookCommandEntry[] = [];
  for (const [event, matcherGroups] of Object.entries(hooksRoot)) {
    if (!Array.isArray(matcherGroups)) continue;
    for (let groupIdx = 0; groupIdx < matcherGroups.length; groupIdx += 1) {
      const group = matcherGroups[groupIdx];
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      const matcher = typeof group.matcher === "string" ? group.matcher : null;
      for (let hookIdx = 0; hookIdx < group.hooks.length; hookIdx += 1) {
        const hook = group.hooks[hookIdx];
        if (!isPlainObject(hook) || typeof hook.command !== "string") continue;
        const args = asStringArray(hook.args);
        const classification = classifyClaudeOrigin(hook.command, args);
        entries.push({
          id: `claude:${event}:${groupIdx}:${hookIdx}`,
          harness: "claude",
          groupName: null,
          enabled: true,
          event,
          format: "matcher_wrapper",
          matcher,
          command: hook.command,
          args,
          timeout: asOptionalNumber(hook.timeout),
          onFailure: asOptionalString(hook.onFailure),
          conditionIf: asOptionalString(hook.if),
          entryIndex: groupIdx,
          subHookIndex: hookIdx,
          origin: classification.origin,
          systemSource: classification.systemSource,
        });
      }
    }
  }
  return entries;
}

function resolveAntigravityEventFormat(
  event: string,
  requested: HookEntryFormat | undefined,
): HookEntryFormat {
  if (ANTIGRAVITY_MATCHER_EVENTS.has(event)) {
    return requested ?? "matcher_wrapper";
  }
  return "direct_command";
}

function validateHookWriteInput(input: HooksWorkflowsUpsertHookInput): string | null {
  const event = input.event.trim();
  if (!EVENT_NAME_RE.test(event)) {
    return "Event name must start with a letter and use only letters, digits, hyphens, or underscores.";
  }
  if (input.command.trim().length === 0) {
    return "Hook command must be a non-empty string.";
  }
  if (
    input.timeout !== undefined &&
    input.timeout !== null &&
    (!Number.isFinite(input.timeout) || input.timeout <= 0 || input.timeout > 3600)
  ) {
    return "Timeout must be a positive number of seconds (at most 3600).";
  }
  if (input.harness === "antigravity") {
    const groupName = input.groupName?.trim() ?? "";
    if (!ANTIGRAVITY_GROUP_NAME_RE.test(groupName)) {
      return "Antigravity hooks require a valid group name (alphanumeric, dots, hyphens, underscores).";
    }
    if (input.args !== undefined && input.args.length > 0) {
      return "Antigravity hooks do not support an args array; pass arguments inside the command string.";
    }
    if (input.format === "matcher_wrapper" && !ANTIGRAVITY_MATCHER_EVENTS.has(event)) {
      return `Antigravity event "${event}" requires direct command format, not a matcher wrapper.`;
    }
  }
  return null;
}

function buildAntigravityCommandObject(
  command: string,
  timeout: number | null | undefined,
  existing?: JsonObject,
): JsonObject {
  const next: JsonObject = existing ? cloneObject(existing) : { type: "command" };
  if (typeof next.type !== "string") next.type = "command";
  next.command = command;
  delete next.args;
  if (timeout !== undefined) {
    if (timeout !== null) {
      next.timeout = timeout;
    } else {
      delete next.timeout;
    }
  }
  return next;
}

function buildClaudeCommandObject(
  input: HooksWorkflowsUpsertHookInput,
  existing?: JsonObject,
): JsonObject {
  const next: JsonObject = existing ? cloneObject(existing) : { type: "command" };
  if (typeof next.type !== "string") next.type = "command";
  next.command = input.command;
  if (input.args !== undefined) {
    const cleanArgs = input.args.filter((arg) => arg.length > 0);
    if (cleanArgs.length > 0) {
      next.args = cleanArgs;
    } else {
      delete next.args;
    }
  }
  if (input.timeout !== undefined) {
    if (input.timeout !== null) {
      next.timeout = input.timeout;
    } else {
      delete next.timeout;
    }
  }
  if (input.onFailure !== undefined) {
    const onFailure = input.onFailure?.trim() ?? "";
    if (onFailure.length > 0) {
      next.onFailure = onFailure;
    } else {
      delete next.onFailure;
    }
  }
  if (input.conditionIf !== undefined) {
    const conditionIf = input.conditionIf?.trim() ?? "";
    if (conditionIf.length > 0) {
      next.if = conditionIf;
    } else {
      delete next.if;
    }
  }
  return next;
}

function quoteShellArg(value: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `"${value.replaceAll("\\", "/").replaceAll('"', '\\"')}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function expectedAntigravityGuardCommand(
  runnerPath: string,
  event: "PreToolUse" | "Stop",
  platform: NodeJS.Platform,
): string {
  return `node ${quoteShellArg(runnerPath, platform)} --harness antigravity --event ${event}`;
}

function buildAntigravityGuardGroup(runnerPath: string, platform: NodeJS.Platform): JsonObject {
  return {
    PreToolUse: [
      {
        matcher: "",
        hooks: [
          {
            type: "command",
            command: expectedAntigravityGuardCommand(runnerPath, "PreToolUse", platform),
            timeout: 15,
          },
        ],
      },
    ],
    Stop: [
      {
        type: "command",
        command: expectedAntigravityGuardCommand(runnerPath, "Stop", platform),
        timeout: 300,
      },
    ],
  };
}

function isHarpiaGuardClaudeSubHook(hook: JsonObject): boolean {
  const command = typeof hook.command === "string" ? hook.command : "";
  const args = asStringArray(hook.args);
  return [command, ...args].some((part) =>
    part.replaceAll("\\", "/").includes(HARPIA_GUARD_RUNNER_FILENAME),
  );
}

function matchesExpectedClaudeGuardSubHook(
  hook: JsonObject,
  runnerPath: string,
  event: "PreToolUse" | "Stop",
): boolean {
  if (hook.command !== "node") return false;
  const args = asStringArray(hook.args);
  return (
    args.length === 5 &&
    args[0] === runnerPath &&
    args[1] === "--harness" &&
    args[2] === "claude" &&
    args[3] === "--event" &&
    args[4] === event
  );
}

function inspectAntigravityGuardState(
  activeDoc: JsonObject,
  runnerPath: string,
  platform: NodeJS.Platform,
): BuiltinGuardHarnessState {
  const groupRaw = activeDoc[HARPIA_ANTIGRAVITY_GUARD_GROUP];
  if (!isPlainObject(groupRaw) || groupRaw.enabled === false) {
    return { installed: false, upToDate: false };
  }
  const parsed = parseAntigravityGroup(HARPIA_ANTIGRAVITY_GUARD_GROUP, groupRaw, true);
  if (!parsed || parsed.hooks.length === 0) {
    return { installed: false, upToDate: false };
  }
  const preCmd = expectedAntigravityGuardCommand(runnerPath, "PreToolUse", platform);
  const stopCmd = expectedAntigravityGuardCommand(runnerPath, "Stop", platform);
  const hasPre = parsed.hooks.some(
    (h) => h.event === "PreToolUse" && h.command === preCmd && (h.matcher ?? "") === "",
  );
  const hasStop = parsed.hooks.some((h) => h.event === "Stop" && h.command === stopCmd);
  return { installed: true, upToDate: hasPre && hasStop };
}

function inspectClaudeGuardState(
  settingsDoc: JsonObject,
  runnerPath: string,
): BuiltinGuardHarnessState {
  const hooksRoot = isPlainObject(settingsDoc.hooks) ? settingsDoc.hooks : null;
  if (!hooksRoot) return { installed: false, upToDate: false };
  let installed = false;
  let hasExpectedPre = false;
  let hasExpectedStop = false;

  for (const event of ["PreToolUse", "Stop"] as const) {
    const groups = Array.isArray(hooksRoot[event]) ? hooksRoot[event] : [];
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      for (const hook of group.hooks) {
        if (!isPlainObject(hook) || !isHarpiaGuardClaudeSubHook(hook)) continue;
        installed = true;
        if (
          event === "PreToolUse" &&
          group.matcher === ".*" &&
          matchesExpectedClaudeGuardSubHook(hook, runnerPath, "PreToolUse")
        ) {
          hasExpectedPre = true;
        }
        if (event === "Stop" && matchesExpectedClaudeGuardSubHook(hook, runnerPath, "Stop")) {
          hasExpectedStop = true;
        }
      }
    }
  }
  return { installed, upToDate: installed && hasExpectedPre && hasExpectedStop };
}

function removeClaudeGuardHooks(doc: JsonObject): {
  readonly changed: boolean;
  readonly next: JsonObject;
} {
  if (!isPlainObject(doc.hooks)) return { changed: false, next: doc };
  const hooksRoot = cloneObject(doc.hooks);
  let changed = false;

  for (const [event, groupsRaw] of Object.entries(hooksRoot)) {
    if (!Array.isArray(groupsRaw)) continue;
    let eventChanged = false;
    const nextGroups: unknown[] = [];
    for (const group of groupsRaw) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }
      const kept = group.hooks.filter(
        (hook) => !isPlainObject(hook) || !isHarpiaGuardClaudeSubHook(hook),
      );
      const groupChanged = kept.length !== group.hooks.length;
      if (groupChanged) {
        changed = true;
        eventChanged = true;
      }
      if (!groupChanged) {
        nextGroups.push(group);
      } else if (kept.length > 0) {
        nextGroups.push({ ...group, hooks: kept });
      }
    }
    if (eventChanged && nextGroups.length === 0) {
      delete hooksRoot[event];
    } else if (eventChanged) {
      hooksRoot[event] = nextGroups;
    }
  }
  if (!changed) return { changed: false, next: doc };
  return { changed: true, next: { ...doc, hooks: hooksRoot } };
}

function upsertClaudeGuardHooks(doc: JsonObject, runnerPath: string): JsonObject {
  const cleaned = removeClaudeGuardHooks(doc).next;
  const hooksRoot: JsonObject = isPlainObject(cleaned.hooks) ? cloneObject(cleaned.hooks) : {};
  const preList = Array.isArray(hooksRoot.PreToolUse) ? [...hooksRoot.PreToolUse] : [];
  preList.push({
    matcher: ".*",
    hooks: [
      {
        type: "command",
        command: "node",
        args: [runnerPath, "--harness", "claude", "--event", "PreToolUse"],
        timeout: 15,
      },
    ],
  });
  hooksRoot.PreToolUse = preList;

  const stopList = Array.isArray(hooksRoot.Stop) ? [...hooksRoot.Stop] : [];
  stopList.push({
    hooks: [
      {
        type: "command",
        command: "node",
        args: [runnerPath, "--harness", "claude", "--event", "Stop"],
        timeout: 300,
      },
    ],
  });
  hooksRoot.Stop = stopList;

  return { ...cleaned, hooks: hooksRoot };
}

function parseBuiltinGuardConfig(data: JsonObject): BuiltinGuardConfig {
  const guardsObj = isPlainObject(data.guards) ? data.guards : {};
  return {
    secretShield:
      typeof guardsObj.secretShield === "boolean"
        ? guardsObj.secretShield
        : DEFAULT_BUILTIN_GUARD_CONFIG.secretShield,
    mainCheckout:
      typeof guardsObj.mainCheckout === "boolean"
        ? guardsObj.mainCheckout
        : DEFAULT_BUILTIN_GUARD_CONFIG.mainCheckout,
    testTamper:
      typeof guardsObj.testTamper === "boolean"
        ? guardsObj.testTamper
        : DEFAULT_BUILTIN_GUARD_CONFIG.testTamper,
    stopGate:
      typeof guardsObj.stopGate === "boolean"
        ? guardsObj.stopGate
        : DEFAULT_BUILTIN_GUARD_CONFIG.stopGate,
  };
}

export interface HooksWorkflowsServiceShape {
  readonly getSnapshot: () => Effect.Effect<HooksWorkflowsSnapshot, HooksWorkflowsError>;
  readonly upsertHook: (
    input: HooksWorkflowsUpsertHookInput,
  ) => Effect.Effect<HooksWorkflowsSnapshot, HooksWorkflowsError>;
  readonly deleteHook: (
    input: HooksWorkflowsDeleteHookInput,
  ) => Effect.Effect<HooksWorkflowsSnapshot, HooksWorkflowsError>;
  readonly toggleAntigravityGroup: (
    input: HooksWorkflowsToggleAntigravityGroupInput,
  ) => Effect.Effect<HooksWorkflowsSnapshot, HooksWorkflowsError>;
  readonly readWorkflow: (
    input: HooksWorkflowsReadWorkflowInput,
  ) => Effect.Effect<AgentWorkflowDocument, HooksWorkflowsError>;
  readonly saveWorkflow: (
    input: HooksWorkflowsSaveWorkflowInput,
  ) => Effect.Effect<HooksWorkflowsSnapshot, HooksWorkflowsError>;
  readonly deleteWorkflow: (
    input: HooksWorkflowsDeleteWorkflowInput,
  ) => Effect.Effect<HooksWorkflowsSnapshot, HooksWorkflowsError>;
  readonly syncBuiltinGuards: (
    input: HooksWorkflowsSyncBuiltinGuardsInput,
  ) => Effect.Effect<HooksWorkflowsSnapshot, HooksWorkflowsError>;
}

export class HooksWorkflowsService extends Context.Service<
  HooksWorkflowsService,
  HooksWorkflowsServiceShape
>()("harpia/hooks/HooksWorkflowsService") {}

interface ResolvedPaths {
  readonly antigravityHooksPath: string;
  readonly antigravityDisabledPath: string;
  readonly claudeSettingsPath: string;
  readonly workflowsDir: string;
  readonly harpiaHooksDir: string;
  readonly guardRunnerPath: string;
  readonly envKeysPath: string;
  readonly guardConfigPath: string;
}

interface LoadedJsonFile {
  readonly path: string;
  readonly exists: boolean;
  readonly revision: string;
  readonly parseError: string | null;
  readonly data: JsonObject;
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digester = yield* Digest.Digest;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const lock = Semaphore.makeUnsafe(1);

  const hashBytes = Effect.fnUntraced(function* (text: string) {
    const bytes = new TextEncoder().encode(text);
    return yield* digester.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));
  });

  const resolvePaths = Effect.fnUntraced(function* (): Effect.fn.Return<ResolvedPaths> {
    const override = yield* hooksWorkflowsHomeConfig.pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isSome(override)) {
      const root = path.resolve(override.value);
      const harpiaHooksDir = path.join(root, ".harpia", "hooks");
      return {
        antigravityHooksPath: path.join(root, ".gemini", "config", "hooks.json"),
        antigravityDisabledPath: path.join(root, ".gemini", "config", "hooks.disabled.json"),
        claudeSettingsPath: path.join(root, ".claude", "settings.json"),
        workflowsDir: path.join(root, ".agents", "workflows"),
        harpiaHooksDir,
        guardRunnerPath: path.join(harpiaHooksDir, HARPIA_GUARD_RUNNER_FILENAME),
        envKeysPath: path.join(harpiaHooksDir, HARPIA_ENV_KEYS_FILENAME),
        guardConfigPath: path.join(harpiaHooksDir, HARPIA_GUARD_CONFIG_FILENAME),
      };
    }

    const agyHome = resolveAntigravityUserHome(platform, environment, homeDirectory);
    const claudeHome = yield* resolveClaudeHomePath({ homePath: "" }, environment).pipe(
      Effect.provideService(Path.Path, path),
    );
    const harpiaHooksDir = path.join(homeDirectory, ".harpia", "hooks");
    return {
      antigravityHooksPath: path.join(agyHome, ".gemini", "config", "hooks.json"),
      antigravityDisabledPath: path.join(agyHome, ".gemini", "config", "hooks.disabled.json"),
      claudeSettingsPath: path.join(claudeHome, "settings.json"),
      workflowsDir: path.join(homeDirectory, ".agents", "workflows"),
      harpiaHooksDir,
      guardRunnerPath: path.join(harpiaHooksDir, HARPIA_GUARD_RUNNER_FILENAME),
      envKeysPath: path.join(harpiaHooksDir, HARPIA_ENV_KEYS_FILENAME),
      guardConfigPath: path.join(harpiaHooksDir, HARPIA_GUARD_CONFIG_FILENAME),
    };
  });

  const readJsonFile = Effect.fnUntraced(function* (
    filePath: string,
  ): Effect.fn.Return<LoadedJsonFile, HooksWorkflowsError> {
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return { path: filePath, exists: false, revision: "missing", parseError: null, data: {} };
    }
    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.tapError((cause) => Effect.logWarning("Failed to read hooks config file", { cause })),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to read hooks configuration file.",
          }),
      ),
    );
    const revision = yield* hashBytes(raw);
    const decoded = yield* decodeJsonRecord(raw).pipe(
      Effect.map((data) => ({ ok: true as const, data })),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to parse hooks config file", { cause }).pipe(
          Effect.as({ ok: false as const, data: {} as JsonObject }),
        ),
      ),
    );
    if (!decoded.ok) {
      return {
        path: filePath,
        exists: true,
        revision,
        parseError: "Configuration file contains invalid JSON or a non-object root.",
        data: {},
      };
    }
    return { path: filePath, exists: true, revision, parseError: null, data: decoded.data };
  });

  const writeJsonFile = Effect.fnUntraced(function* (
    filePath: string,
    data: JsonObject,
  ): Effect.fn.Return<void, HooksWorkflowsError> {
    const encoded = yield* encodeJsonRecordPretty(data).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to serialize hooks config file", { cause }),
      ),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to serialize hooks configuration.",
          }),
      ),
    );
    yield* writeFileStringAtomically({ filePath, contents: `${encoded}\n` }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError((cause) => Effect.logWarning("Failed to write hooks config file", { cause })),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to save hooks configuration file.",
          }),
      ),
    );
  });

  const combineAntigravityRevision = Effect.fnUntraced(function* (
    active: LoadedJsonFile,
    disabled: LoadedJsonFile,
  ) {
    if (!active.exists && !disabled.exists) return "missing";
    return yield* hashBytes(`${active.revision}:${disabled.revision}`);
  });

  const assertRevision = (expected: string | undefined, actual: string) => {
    if (expected !== undefined && expected !== actual) {
      return Effect.fail(
        new HooksWorkflowsError({
          code: "conflict",
          detail:
            "Hooks configuration changed on disk since it was last loaded. Refresh and retry.",
        }),
      );
    }
    return Effect.void;
  };

  const canonicalizeAllowingMissingTail = Effect.fnUntraced(function* (
    targetPath: string,
  ): Effect.fn.Return<string, HooksWorkflowsError> {
    let probe = path.resolve(targetPath);
    const missingSegments: string[] = [];
    while (true) {
      const resolved = yield* fs.realPath(probe).pipe(
        Effect.asSome,
        Effect.catchIf(
          (err) => err.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
        Effect.tapError((cause) => Effect.logWarning("Failed to resolve workflow path", { cause })),
        Effect.mapError(
          () =>
            new HooksWorkflowsError({
              code: "storage_error",
              detail: "Unable to resolve workflow file path.",
            }),
        ),
      );
      if (Option.isSome(resolved)) {
        return missingSegments.length === 0
          ? resolved.value
          : path.join(resolved.value, ...missingSegments.toReversed());
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return probe;
      }
      missingSegments.push(path.basename(probe));
      probe = parent;
    }
  });

  const resolveSafeWorkflowPath = Effect.fnUntraced(function* (
    workflowsDir: string,
    name: string,
    requireExisting: boolean,
  ): Effect.fn.Return<string, HooksWorkflowsError> {
    if (!validateWorkflowFilename(name)) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail:
          "Workflow filename must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\\.py$ with no path separators.",
      });
    }
    const candidate = path.join(workflowsDir, name);
    const dirExists = yield* fs.exists(workflowsDir).pipe(Effect.orElseSucceed(() => false));
    if (!dirExists) {
      if (requireExisting) {
        return yield* new HooksWorkflowsError({
          code: "not_found",
          detail: `Workflow "${name}" was not found.`,
        });
      }
      return candidate;
    }

    const canonicalDir = yield* fs.realPath(workflowsDir).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to resolve workflows directory", { cause }),
      ),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to resolve workflows directory.",
          }),
      ),
    );
    const prefix = canonicalDir.endsWith(path.sep) ? canonicalDir : `${canonicalDir}${path.sep}`;
    const canonicalCandidate = path.join(canonicalDir, name);

    const resolvedTarget = yield* resolveSymlinkTarget(canonicalCandidate).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to resolve workflow symlink target", { cause }),
      ),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "invalid_request",
            detail: "Workflow symlink points outside the workflows directory.",
          }),
      ),
    );
    const canonicalTarget = yield* canonicalizeAllowingMissingTail(resolvedTarget);
    if (!canonicalTarget.startsWith(prefix)) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Workflow symlink points outside the workflows directory.",
      });
    }

    const fileExists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (!fileExists) {
      if (requireExisting) {
        return yield* new HooksWorkflowsError({
          code: "not_found",
          detail: `Workflow "${name}" was not found.`,
        });
      }
      return canonicalTarget;
    }

    const canonicalFile = yield* fs.realPath(candidate).pipe(
      Effect.tapError((cause) => Effect.logWarning("Failed to resolve workflow path", { cause })),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to resolve workflow file path.",
          }),
      ),
    );
    if (!canonicalFile.startsWith(prefix)) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Workflow symlink points outside the workflows directory.",
      });
    }
    return canonicalFile;
  });

  const listWorkflows = Effect.fnUntraced(function* (
    workflowsDir: string,
  ): Effect.fn.Return<readonly AgentWorkflowSummary[], HooksWorkflowsError> {
    const exists = yield* fs.exists(workflowsDir).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return [];
    const entries = yield* fs.readDirectory(workflowsDir).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to list workflows directory", { cause }),
      ),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to read workflows directory.",
          }),
      ),
    );
    const canonicalDir = yield* fs
      .realPath(workflowsDir)
      .pipe(Effect.orElseSucceed(() => workflowsDir));
    const prefix = canonicalDir.endsWith(path.sep) ? canonicalDir : `${canonicalDir}${path.sep}`;

    const results: AgentWorkflowSummary[] = [];
    for (const entry of [...entries].toSorted()) {
      if (!validateWorkflowFilename(entry)) continue;
      const fullPath = path.join(workflowsDir, entry);
      const resolvedPath = yield* fs.realPath(fullPath).pipe(Effect.orElseSucceed(() => ""));
      if (!resolvedPath || !resolvedPath.startsWith(prefix)) continue;

      const info = yield* fs.stat(resolvedPath).pipe(Effect.orElseSucceed(() => null));
      if (!info || info.type !== "File") continue;
      const sizeBytes = Number(info.size);
      const mtimeDate = Option.getOrUndefined(info.mtime);
      const updatedAt = mtimeDate
        ? DateTime.formatIso(DateTime.makeUnsafe(mtimeDate.getTime()))
        : DateTime.formatIso(DateTime.makeUnsafe(0));

      const description =
        sizeBytes <= MAX_WORKFLOW_BYTES
          ? yield* fs.readFileString(resolvedPath).pipe(
              Effect.map(extractWorkflowDescription),
              Effect.orElseSucceed(() => null),
            )
          : null;

      results.push({
        name: entry,
        path: fullPath,
        sizeBytes,
        updatedAt,
        description,
      });
    }
    return results;
  });

  const readSnapshotUnlocked = Effect.fnUntraced(function* (): Effect.fn.Return<
    HooksWorkflowsSnapshot,
    HooksWorkflowsError
  > {
    const paths = yield* resolvePaths();
    const agyActive = yield* readJsonFile(paths.antigravityHooksPath);
    const agyDisabled = yield* readJsonFile(paths.antigravityDisabledPath);
    const agyRevision = yield* combineAntigravityRevision(agyActive, agyDisabled);
    const claudeFile = yield* readJsonFile(paths.claudeSettingsPath);

    const parsedAgy =
      agyActive.parseError === null && agyDisabled.parseError === null
        ? parseAntigravityDocuments(agyActive.data, agyDisabled.data)
        : { groups: [], hooks: [] };
    const parsedClaude =
      claudeFile.parseError === null ? parseClaudeSettingsHooks(claudeFile.data) : [];

    const agySummary: HarnessHooksSummary = {
      harness: "antigravity",
      path: paths.antigravityHooksPath,
      exists: agyActive.exists || agyDisabled.exists,
      revision: agyRevision,
      parseError: agyActive.parseError ?? agyDisabled.parseError,
      hookCount: parsedAgy.hooks.length,
    };

    const claudeSummary: HarnessHooksSummary = {
      harness: "claude",
      path: paths.claudeSettingsPath,
      exists: claudeFile.exists,
      revision: claudeFile.revision,
      parseError: claudeFile.parseError,
      hookCount: parsedClaude.length,
    };

    const workflows = yield* listWorkflows(paths.workflowsDir);
    const runnerRaw = yield* fs
      .readFileString(paths.guardRunnerPath)
      .pipe(Effect.orElseSucceed(() => null));
    const envKeysRaw = yield* fs
      .readFileString(paths.envKeysPath)
      .pipe(Effect.orElseSucceed(() => null));
    const guardConfigFile = yield* readJsonFile(paths.guardConfigPath);
    const guards =
      guardConfigFile.exists && guardConfigFile.parseError === null
        ? parseBuiltinGuardConfig(guardConfigFile.data)
        : DEFAULT_BUILTIN_GUARD_CONFIG;
    const builtinGuardrails: BuiltinGuardrailsStatus = {
      runnerPath: paths.guardRunnerPath,
      envKeysPath: paths.envKeysPath,
      configPath: paths.guardConfigPath,
      runnerInstalled: runnerRaw !== null && envKeysRaw !== null,
      runnerUpToDate:
        runnerRaw === HARPIA_GUARD_RUNNER_SOURCE &&
        envKeysRaw === HARPIA_ENV_KEYS_SOURCE &&
        guardConfigFile.parseError === null,
      antigravity:
        agyActive.parseError === null
          ? inspectAntigravityGuardState(agyActive.data, paths.guardRunnerPath, platform)
          : { installed: false, upToDate: false },
      claude:
        claudeFile.parseError === null
          ? inspectClaudeGuardState(claudeFile.data, paths.guardRunnerPath)
          : { installed: false, upToDate: false },
      guards,
    };

    return {
      antigravity: agySummary,
      claude: claudeSummary,
      antigravityGroups: parsedAgy.groups,
      hooks: [...parsedAgy.hooks, ...parsedClaude],
      workflowsDir: paths.workflowsDir,
      workflows,
      builtinGuardrails,
    };
  });

  const requireSystemConfirm = (origin: HookOrigin, confirmSystem: boolean | undefined) => {
    if (origin === "system" && confirmSystem !== true) {
      return Effect.fail(
        new HooksWorkflowsError({
          code: "system_hook_protected",
          detail:
            "This hook is managed by Orca, Harpia, or ai-memory. Explicit confirmation is required to modify, disable, or delete it.",
        }),
      );
    }
    return Effect.void;
  };

  const upsertAntigravityHookUnlocked = Effect.fnUntraced(function* (
    paths: ResolvedPaths,
    input: HooksWorkflowsUpsertHookInput,
  ): Effect.fn.Return<void, HooksWorkflowsError> {
    const agyActive = yield* readJsonFile(paths.antigravityHooksPath);
    const agyDisabled = yield* readJsonFile(paths.antigravityDisabledPath);
    if (agyActive.parseError !== null || agyDisabled.parseError !== null) {
      return yield* new HooksWorkflowsError({
        code: "storage_error",
        detail: "Cannot edit Antigravity hooks while hooks.json contains invalid JSON.",
      });
    }
    const revision = yield* combineAntigravityRevision(agyActive, agyDisabled);
    yield* assertRevision(input.expectedRevision, revision);

    const groupName = input.groupName?.trim() ?? "";
    const event = input.event.trim();
    const targetInDisabled =
      !Object.hasOwn(agyActive.data, groupName) && Object.hasOwn(agyDisabled.data, groupName);
    const doc = cloneObject(targetInDisabled ? agyDisabled.data : agyActive.data);
    const targetPath = targetInDisabled
      ? paths.antigravityDisabledPath
      : paths.antigravityHooksPath;

    const existingGroupRaw = doc[groupName];
    const existingGroupParsed =
      existingGroupRaw !== undefined
        ? parseAntigravityGroup(groupName, existingGroupRaw, !targetInDisabled)
        : null;

    const existingCommands = existingGroupParsed?.hooks.map((h) => h.command) ?? [];
    const targetClassification = classifyAntigravityOrigin(groupName, [
      ...existingCommands,
      input.command,
    ]);
    yield* requireSystemConfirm(targetClassification.origin, input.confirmSystem);

    const groupObj: JsonObject = isPlainObject(existingGroupRaw)
      ? cloneObject(existingGroupRaw)
      : {};
    const existingEventList = Array.isArray(groupObj[event]) ? [...groupObj[event]] : [];
    const resolvedFormat = resolveAntigravityEventFormat(event, input.format);

    if (input.mode === "create") {
      const cmdObj = buildAntigravityCommandObject(input.command, input.timeout);
      if (resolvedFormat === "matcher_wrapper") {
        existingEventList.push({
          matcher: input.matcher ?? "*",
          hooks: [cmdObj],
        });
      } else {
        existingEventList.push(cmdObj);
      }
      groupObj[event] = existingEventList;
      doc[groupName] = groupObj;
      yield* writeJsonFile(targetPath, doc);
      return;
    }

    if (input.entryIndex === undefined || !Number.isInteger(input.entryIndex)) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Updating an Antigravity hook requires a valid entryIndex.",
      });
    }
    if (
      input.subHookIndex !== undefined &&
      input.subHookIndex !== null &&
      !Number.isInteger(input.subHookIndex)
    ) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Updating an Antigravity hook requires an integer subHookIndex.",
      });
    }
    const existingEntry = existingEventList[input.entryIndex];
    if (!isPlainObject(existingEntry)) {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Antigravity hook entry was not found.",
      });
    }

    if (Array.isArray(existingEntry.hooks)) {
      const subIdx = input.subHookIndex ?? 0;
      const subHooks = [...existingEntry.hooks];
      const existingSub = subHooks[subIdx];
      if (!isPlainObject(existingSub)) {
        return yield* new HooksWorkflowsError({
          code: "not_found",
          detail: "Target Antigravity hook command was not found.",
        });
      }
      const nextEntry = cloneObject(existingEntry);
      if (input.matcher !== undefined) {
        nextEntry.matcher = input.matcher ?? "";
      }
      subHooks[subIdx] = buildAntigravityCommandObject(input.command, input.timeout, existingSub);
      nextEntry.hooks = subHooks;
      existingEventList[input.entryIndex] = nextEntry;
    } else {
      existingEventList[input.entryIndex] = buildAntigravityCommandObject(
        input.command,
        input.timeout,
        existingEntry,
      );
    }

    groupObj[event] = existingEventList;
    doc[groupName] = groupObj;
    yield* writeJsonFile(targetPath, doc);
  });

  const upsertClaudeHookUnlocked = Effect.fnUntraced(function* (
    paths: ResolvedPaths,
    input: HooksWorkflowsUpsertHookInput,
  ): Effect.fn.Return<void, HooksWorkflowsError> {
    const claudeFile = yield* readJsonFile(paths.claudeSettingsPath);
    if (claudeFile.parseError !== null) {
      return yield* new HooksWorkflowsError({
        code: "storage_error",
        detail: "Cannot edit Claude Code hooks while settings.json contains invalid JSON.",
      });
    }
    yield* assertRevision(input.expectedRevision, claudeFile.revision);

    const event = input.event.trim();
    const doc = cloneObject(claudeFile.data);
    const hooksRoot: JsonObject = isPlainObject(doc.hooks) ? cloneObject(doc.hooks) : {};
    const eventList: unknown[] = Array.isArray(hooksRoot[event]) ? [...hooksRoot[event]] : [];

    if (input.mode === "create") {
      const classification = classifyClaudeOrigin(input.command, input.args ?? []);
      yield* requireSystemConfirm(classification.origin, input.confirmSystem);

      const newHook = buildClaudeCommandObject(input);
      const matcherValue = input.matcher ?? null;
      const groupObj: JsonObject =
        matcherValue !== null ? { matcher: matcherValue, hooks: [newHook] } : { hooks: [newHook] };
      eventList.push(groupObj);
      hooksRoot[event] = eventList;
      doc.hooks = hooksRoot;
      yield* writeJsonFile(paths.claudeSettingsPath, doc);
      return;
    }

    if (
      input.entryIndex === undefined ||
      input.subHookIndex === undefined ||
      input.subHookIndex === null ||
      !Number.isInteger(input.entryIndex) ||
      !Number.isInteger(input.subHookIndex)
    ) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Updating a Claude Code hook requires valid entryIndex and subHookIndex.",
      });
    }

    const existingGroup = eventList[input.entryIndex];
    if (!isPlainObject(existingGroup) || !Array.isArray(existingGroup.hooks)) {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Claude Code hook group was not found.",
      });
    }
    const existingSubHooks = [...existingGroup.hooks];
    const existingHook = existingSubHooks[input.subHookIndex];
    if (!isPlainObject(existingHook) || typeof existingHook.command !== "string") {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Claude Code hook entry was not found.",
      });
    }

    const existingArgs = asStringArray(existingHook.args);
    const existingOrigin = classifyClaudeOrigin(existingHook.command, existingArgs).origin;
    const nextOrigin = classifyClaudeOrigin(input.command, input.args ?? existingArgs).origin;
    yield* requireSystemConfirm(
      existingOrigin === "system" || nextOrigin === "system" ? "system" : "user",
      input.confirmSystem,
    );

    const nextGroup = cloneObject(existingGroup);
    if (input.matcher !== undefined) {
      if (input.matcher === null) {
        delete nextGroup.matcher;
      } else {
        nextGroup.matcher = input.matcher;
      }
    }
    existingSubHooks[input.subHookIndex] = buildClaudeCommandObject(input, existingHook);
    nextGroup.hooks = existingSubHooks;
    eventList[input.entryIndex] = nextGroup;
    hooksRoot[event] = eventList;
    doc.hooks = hooksRoot;
    yield* writeJsonFile(paths.claudeSettingsPath, doc);
  });

  const deleteAntigravityHookUnlocked = Effect.fnUntraced(function* (
    paths: ResolvedPaths,
    input: HooksWorkflowsDeleteHookInput,
  ): Effect.fn.Return<void, HooksWorkflowsError> {
    const agyActive = yield* readJsonFile(paths.antigravityHooksPath);
    const agyDisabled = yield* readJsonFile(paths.antigravityDisabledPath);
    if (agyActive.parseError !== null || agyDisabled.parseError !== null) {
      return yield* new HooksWorkflowsError({
        code: "storage_error",
        detail: "Cannot delete Antigravity hooks while hooks.json contains invalid JSON.",
      });
    }
    const revision = yield* combineAntigravityRevision(agyActive, agyDisabled);
    yield* assertRevision(input.expectedRevision, revision);

    const groupName = input.groupName?.trim() ?? "";
    if (groupName.length === 0) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Deleting an Antigravity hook requires groupName.",
      });
    }

    const inActive = Object.hasOwn(agyActive.data, groupName);
    const inDisabled = !inActive && Object.hasOwn(agyDisabled.data, groupName);
    if (!inActive && !inDisabled) {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: `Antigravity hook group "${groupName}" was not found.`,
      });
    }

    const doc = cloneObject(inActive ? agyActive.data : agyDisabled.data);
    const targetPath = inActive ? paths.antigravityHooksPath : paths.antigravityDisabledPath;
    const parsedGroup = parseAntigravityGroup(groupName, doc[groupName], inActive);
    const origin = parsedGroup?.summary.origin ?? classifyAntigravityOrigin(groupName, []).origin;
    yield* requireSystemConfirm(origin, input.confirmSystem);

    if (input.deleteWholeGroup === true) {
      delete doc[groupName];
      // Always write {} instead of unlinking hooks.json so Antigravity profile symlinks stay valid.
      yield* writeJsonFile(targetPath, doc);
      return;
    }

    const event = input.event?.trim() ?? "";
    if (
      event.length === 0 ||
      input.entryIndex === undefined ||
      !Number.isInteger(input.entryIndex)
    ) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Deleting a single Antigravity hook requires event and entryIndex.",
      });
    }
    if (
      input.subHookIndex !== undefined &&
      input.subHookIndex !== null &&
      !Number.isInteger(input.subHookIndex)
    ) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Deleting an Antigravity hook requires an integer subHookIndex.",
      });
    }

    const groupRaw = doc[groupName];
    if (!isPlainObject(groupRaw) || !Array.isArray(groupRaw[event])) {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Antigravity hook event was not found.",
      });
    }

    const groupObj = cloneObject(groupRaw);
    const eventList = [...groupRaw[event]];
    const entry = eventList[input.entryIndex];
    if (!isPlainObject(entry)) {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Antigravity hook entry was not found.",
      });
    }

    if (
      Array.isArray(entry.hooks) &&
      input.subHookIndex !== undefined &&
      input.subHookIndex !== null
    ) {
      const subHooks = [...entry.hooks];
      if (input.subHookIndex < 0 || input.subHookIndex >= subHooks.length) {
        return yield* new HooksWorkflowsError({
          code: "not_found",
          detail: "Target Antigravity hook command was not found.",
        });
      }
      subHooks.splice(input.subHookIndex, 1);
      if (subHooks.length === 0) {
        eventList.splice(input.entryIndex, 1);
      } else {
        eventList[input.entryIndex] = { ...entry, hooks: subHooks };
      }
    } else {
      eventList.splice(input.entryIndex, 1);
    }

    if (eventList.length === 0) {
      delete groupObj[event];
    } else {
      groupObj[event] = eventList;
    }

    const remainingEvents = Object.entries(groupObj).filter(
      ([k, v]) => !NON_EVENT_GROUP_KEYS.has(k) && Array.isArray(v) && v.length > 0,
    );
    if (remainingEvents.length === 0) {
      delete doc[groupName];
    } else {
      doc[groupName] = groupObj;
    }

    yield* writeJsonFile(targetPath, doc);
  });

  const deleteClaudeHookUnlocked = Effect.fnUntraced(function* (
    paths: ResolvedPaths,
    input: HooksWorkflowsDeleteHookInput,
  ): Effect.fn.Return<void, HooksWorkflowsError> {
    const claudeFile = yield* readJsonFile(paths.claudeSettingsPath);
    if (claudeFile.parseError !== null) {
      return yield* new HooksWorkflowsError({
        code: "storage_error",
        detail: "Cannot delete Claude Code hooks while settings.json contains invalid JSON.",
      });
    }
    yield* assertRevision(input.expectedRevision, claudeFile.revision);

    const event = input.event?.trim() ?? "";
    if (
      event.length === 0 ||
      input.entryIndex === undefined ||
      input.subHookIndex === undefined ||
      input.subHookIndex === null ||
      !Number.isInteger(input.entryIndex) ||
      !Number.isInteger(input.subHookIndex)
    ) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Deleting a Claude Code hook requires event, entryIndex, and subHookIndex.",
      });
    }

    const doc = cloneObject(claudeFile.data);
    if (!isPlainObject(doc.hooks) || !Array.isArray(doc.hooks[event])) {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Claude Code hook event was not found.",
      });
    }
    const hooksRoot = cloneObject(doc.hooks);
    const eventList = [...doc.hooks[event]];
    const group = eventList[input.entryIndex];
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Claude Code hook group was not found.",
      });
    }

    const subHooks = [...group.hooks];
    const targetHook = subHooks[input.subHookIndex];
    if (!isPlainObject(targetHook) || typeof targetHook.command !== "string") {
      return yield* new HooksWorkflowsError({
        code: "not_found",
        detail: "Target Claude Code hook entry was not found.",
      });
    }

    const origin = classifyClaudeOrigin(targetHook.command, asStringArray(targetHook.args)).origin;
    yield* requireSystemConfirm(origin, input.confirmSystem);

    subHooks.splice(input.subHookIndex, 1);
    if (subHooks.length === 0) {
      eventList.splice(input.entryIndex, 1);
    } else {
      eventList[input.entryIndex] = { ...group, hooks: subHooks };
    }

    if (eventList.length === 0) {
      delete hooksRoot[event];
    } else {
      hooksRoot[event] = eventList;
    }
    doc.hooks = hooksRoot;
    yield* writeJsonFile(paths.claudeSettingsPath, doc);
  });

  const getSnapshot = Effect.fn("HooksWorkflowsService.getSnapshot")(function* () {
    return yield* readSnapshotUnlocked();
  });

  const upsertHook = Effect.fn("HooksWorkflowsService.upsertHook")(function* (
    input: HooksWorkflowsUpsertHookInput,
  ) {
    const validationError = validateHookWriteInput(input);
    if (validationError !== null) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: validationError,
      });
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const paths = yield* resolvePaths();
        if (input.harness === "antigravity") {
          yield* upsertAntigravityHookUnlocked(paths, input);
        } else {
          yield* upsertClaudeHookUnlocked(paths, input);
        }
        return yield* readSnapshotUnlocked();
      }),
    );
  });

  const deleteHook = Effect.fn("HooksWorkflowsService.deleteHook")(function* (
    input: HooksWorkflowsDeleteHookInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const paths = yield* resolvePaths();
        if (input.harness === "antigravity") {
          yield* deleteAntigravityHookUnlocked(paths, input);
        } else {
          yield* deleteClaudeHookUnlocked(paths, input);
        }
        return yield* readSnapshotUnlocked();
      }),
    );
  });

  const toggleAntigravityGroup = Effect.fn("HooksWorkflowsService.toggleAntigravityGroup")(
    function* (input: HooksWorkflowsToggleAntigravityGroupInput) {
      const groupName = input.groupName.trim();
      if (groupName.length === 0) {
        return yield* new HooksWorkflowsError({
          code: "invalid_request",
          detail: "Group name is required.",
        });
      }

      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const paths = yield* resolvePaths();
          const agyActive = yield* readJsonFile(paths.antigravityHooksPath);
          const agyDisabled = yield* readJsonFile(paths.antigravityDisabledPath);
          if (agyActive.parseError !== null || agyDisabled.parseError !== null) {
            return yield* new HooksWorkflowsError({
              code: "storage_error",
              detail: "Cannot toggle Antigravity hooks while hooks.json contains invalid JSON.",
            });
          }
          const revision = yield* combineAntigravityRevision(agyActive, agyDisabled);
          yield* assertRevision(input.expectedRevision, revision);

          const activeDoc = cloneObject(agyActive.data);
          const disabledDoc = cloneObject(agyDisabled.data);

          if (!input.enabled) {
            if (!Object.hasOwn(activeDoc, groupName)) {
              if (Object.hasOwn(disabledDoc, groupName)) {
                return yield* readSnapshotUnlocked();
              }
              return yield* new HooksWorkflowsError({
                code: "not_found",
                detail: `Antigravity hook group "${groupName}" was not found.`,
              });
            }
            const parsed = parseAntigravityGroup(groupName, activeDoc[groupName], true);
            const origin =
              parsed?.summary.origin ?? classifyAntigravityOrigin(groupName, []).origin;
            yield* requireSystemConfirm(origin, input.confirmSystem);

            disabledDoc[groupName] = activeDoc[groupName];
            delete activeDoc[groupName];
            yield* writeJsonFile(paths.antigravityDisabledPath, disabledDoc);
            yield* writeJsonFile(paths.antigravityHooksPath, activeDoc);
          } else {
            if (!Object.hasOwn(disabledDoc, groupName)) {
              if (Object.hasOwn(activeDoc, groupName)) {
                const existingGroup = activeDoc[groupName];
                if (isPlainObject(existingGroup) && existingGroup.enabled === false) {
                  const parsed = parseAntigravityGroup(groupName, existingGroup, true);
                  const origin =
                    parsed?.summary.origin ?? classifyAntigravityOrigin(groupName, []).origin;
                  yield* requireSystemConfirm(origin, input.confirmSystem);

                  const nextGroup = cloneObject(existingGroup);
                  delete nextGroup.enabled;
                  activeDoc[groupName] = nextGroup;
                  yield* writeJsonFile(paths.antigravityHooksPath, activeDoc);
                }
                return yield* readSnapshotUnlocked();
              }
              return yield* new HooksWorkflowsError({
                code: "not_found",
                detail: `Antigravity hook group "${groupName}" was not found.`,
              });
            }
            const parsed = parseAntigravityGroup(groupName, disabledDoc[groupName], false);
            const origin =
              parsed?.summary.origin ?? classifyAntigravityOrigin(groupName, []).origin;
            yield* requireSystemConfirm(origin, input.confirmSystem);

            const restoredGroup = disabledDoc[groupName];
            if (isPlainObject(restoredGroup) && restoredGroup.enabled === false) {
              const nextGroup = cloneObject(restoredGroup);
              delete nextGroup.enabled;
              activeDoc[groupName] = nextGroup;
            } else {
              activeDoc[groupName] = restoredGroup;
            }
            delete disabledDoc[groupName];
            yield* writeJsonFile(paths.antigravityHooksPath, activeDoc);
            yield* writeJsonFile(paths.antigravityDisabledPath, disabledDoc);
          }

          return yield* readSnapshotUnlocked();
        }),
      );
    },
  );

  const readWorkflow = Effect.fn("HooksWorkflowsService.readWorkflow")(function* (
    input: HooksWorkflowsReadWorkflowInput,
  ) {
    const paths = yield* resolvePaths();
    const safePath = yield* resolveSafeWorkflowPath(paths.workflowsDir, input.name, true);
    const info = yield* fs.stat(safePath).pipe(
      Effect.tapError((cause) => Effect.logWarning("Failed to stat workflow file", { cause })),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to read workflow metadata.",
          }),
      ),
    );
    if (info.type !== "File") {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Workflow target must be a regular file.",
      });
    }
    const sizeBytes = Number(info.size);
    if (sizeBytes > MAX_WORKFLOW_BYTES) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Workflow file exceeds the 512 KiB size limit.",
      });
    }
    const content = yield* fs.readFileString(safePath).pipe(
      Effect.tapError((cause) => Effect.logWarning("Failed to read workflow file", { cause })),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to read workflow file.",
          }),
      ),
    );
    const mtimeDate = Option.getOrUndefined(info.mtime);
    const updatedAt = mtimeDate
      ? DateTime.formatIso(DateTime.makeUnsafe(mtimeDate.getTime()))
      : DateTime.formatIso(DateTime.makeUnsafe(0));

    return {
      name: input.name,
      path: path.join(paths.workflowsDir, input.name),
      sizeBytes,
      updatedAt,
      content,
    } satisfies AgentWorkflowDocument;
  });

  const saveWorkflow = Effect.fn("HooksWorkflowsService.saveWorkflow")(function* (
    input: HooksWorkflowsSaveWorkflowInput,
  ) {
    const byteLength = new TextEncoder().encode(input.content).byteLength;
    if (byteLength > MAX_WORKFLOW_BYTES) {
      return yield* new HooksWorkflowsError({
        code: "invalid_request",
        detail: "Workflow content exceeds the 512 KiB size limit.",
      });
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const paths = yield* resolvePaths();
        const safePath = yield* resolveSafeWorkflowPath(paths.workflowsDir, input.name, false);
        yield* writeFileStringAtomically({ filePath: safePath, contents: input.content }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.tapError((cause) => Effect.logWarning("Failed to save workflow file", { cause })),
          Effect.mapError(
            () =>
              new HooksWorkflowsError({
                code: "storage_error",
                detail: "Unable to save workflow file.",
              }),
          ),
        );
        return yield* readSnapshotUnlocked();
      }),
    );
  });

  const deleteWorkflow = Effect.fn("HooksWorkflowsService.deleteWorkflow")(function* (
    input: HooksWorkflowsDeleteWorkflowInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const paths = yield* resolvePaths();
        const safePath = yield* resolveSafeWorkflowPath(paths.workflowsDir, input.name, true);
        // Remove the symlink/entry inside workflowsDir (never unlink outside).
        const entryPath = path.join(paths.workflowsDir, input.name);
        yield* fs.remove(entryPath).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to delete workflow file", { cause, safePath }),
          ),
          Effect.mapError(
            () =>
              new HooksWorkflowsError({
                code: "storage_error",
                detail: "Unable to delete workflow file.",
              }),
          ),
        );
        return yield* readSnapshotUnlocked();
      }),
    );
  });

  const writeExecutableScript = Effect.fnUntraced(function* (
    filePath: string,
    contents: string,
  ): Effect.fn.Return<void, HooksWorkflowsError> {
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to write Harpia guard script", { cause }),
      ),
      Effect.mapError(
        () =>
          new HooksWorkflowsError({
            code: "storage_error",
            detail: "Unable to write Harpia built-in guard script.",
          }),
      ),
    );
    yield* fs.chmod(filePath, 0o755).pipe(Effect.ignore);
  });

  const syncBuiltinGuards = Effect.fn("HooksWorkflowsService.syncBuiltinGuards")(function* (
    input: HooksWorkflowsSyncBuiltinGuardsInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const paths = yield* resolvePaths();
        const targetHarnesses: readonly HookHarness[] =
          input.harnesses && input.harnesses.length > 0
            ? input.harnesses
            : ["antigravity", "claude"];
        const wantAgy = targetHarnesses.includes("antigravity");
        const wantClaude = targetHarnesses.includes("claude");

        const agyActive = wantAgy ? yield* readJsonFile(paths.antigravityHooksPath) : null;
        const agyDisabled = wantAgy ? yield* readJsonFile(paths.antigravityDisabledPath) : null;
        const claudeFile = wantClaude ? yield* readJsonFile(paths.claudeSettingsPath) : null;

        if (agyActive && (agyActive.parseError !== null || agyDisabled?.parseError !== null)) {
          return yield* new HooksWorkflowsError({
            code: "storage_error",
            detail: "Cannot update Antigravity hooks while hooks.json contains invalid JSON.",
          });
        }
        if (claudeFile && claudeFile.parseError !== null) {
          return yield* new HooksWorkflowsError({
            code: "storage_error",
            detail: "Cannot update Claude Code hooks while settings.json contains invalid JSON.",
          });
        }

        const unregisterHarnesses = Effect.gen(function* () {
          if (agyActive && agyDisabled) {
            if (Object.hasOwn(agyActive.data, HARPIA_ANTIGRAVITY_GUARD_GROUP)) {
              const nextActive = cloneObject(agyActive.data);
              delete nextActive[HARPIA_ANTIGRAVITY_GUARD_GROUP];
              yield* writeJsonFile(paths.antigravityHooksPath, nextActive);
            }
            if (Object.hasOwn(agyDisabled.data, HARPIA_ANTIGRAVITY_GUARD_GROUP)) {
              const nextDisabled = cloneObject(agyDisabled.data);
              delete nextDisabled[HARPIA_ANTIGRAVITY_GUARD_GROUP];
              yield* writeJsonFile(paths.antigravityDisabledPath, nextDisabled);
            }
          }
          if (claudeFile && claudeFile.exists) {
            const removed = removeClaudeGuardHooks(claudeFile.data);
            if (removed.changed) {
              yield* writeJsonFile(paths.claudeSettingsPath, removed.next);
            }
          }
        });

        if (input.action === "uninstall") {
          yield* unregisterHarnesses;
          return yield* readSnapshotUnlocked();
        }

        const existingCfgFile = yield* readJsonFile(paths.guardConfigPath);
        const currentGuards =
          existingCfgFile.exists && existingCfgFile.parseError === null
            ? parseBuiltinGuardConfig(existingCfgFile.data)
            : DEFAULT_BUILTIN_GUARD_CONFIG;
        const explicitAllFalse =
          input.guards !== undefined &&
          input.guards.secretShield === false &&
          input.guards.mainCheckout === false &&
          input.guards.testTamper === false &&
          input.guards.stopGate === false;
        let nextGuards: BuiltinGuardConfig = {
          secretShield: input.guards?.secretShield ?? currentGuards.secretShield,
          mainCheckout: input.guards?.mainCheckout ?? currentGuards.mainCheckout,
          testTamper: input.guards?.testTamper ?? currentGuards.testTamper,
          stopGate: input.guards?.stopGate ?? currentGuards.stopGate,
        };

        let anyGuardEnabled =
          nextGuards.secretShield ||
          nextGuards.mainCheckout ||
          nextGuards.testTamper ||
          nextGuards.stopGate;

        if (input.action === "install" && !anyGuardEnabled && !explicitAllFalse) {
          nextGuards = {
            secretShield: input.guards?.secretShield ?? DEFAULT_BUILTIN_GUARD_CONFIG.secretShield,
            mainCheckout: input.guards?.mainCheckout ?? DEFAULT_BUILTIN_GUARD_CONFIG.mainCheckout,
            testTamper: input.guards?.testTamper ?? DEFAULT_BUILTIN_GUARD_CONFIG.testTamper,
            stopGate: input.guards?.stopGate ?? DEFAULT_BUILTIN_GUARD_CONFIG.stopGate,
          };
          anyGuardEnabled =
            nextGuards.secretShield ||
            nextGuards.mainCheckout ||
            nextGuards.testTamper ||
            nextGuards.stopGate;
        }

        const agyInstalled =
          agyActive !== null &&
          inspectAntigravityGuardState(agyActive.data, paths.guardRunnerPath, platform).installed;
        const claudeInstalled =
          claudeFile !== null &&
          inspectClaudeGuardState(claudeFile.data, paths.guardRunnerPath).installed;

        if (input.action === "update" && !agyInstalled && !claudeInstalled) {
          yield* writeJsonFile(paths.guardConfigPath, {
            version: 1,
            envKeysPath: paths.envKeysPath,
            guards: nextGuards,
          });
          return yield* readSnapshotUnlocked();
        }

        yield* writeExecutableScript(paths.guardRunnerPath, HARPIA_GUARD_RUNNER_SOURCE);
        yield* writeExecutableScript(paths.envKeysPath, HARPIA_ENV_KEYS_SOURCE);
        yield* writeJsonFile(paths.guardConfigPath, {
          version: 1,
          envKeysPath: paths.envKeysPath,
          guards: nextGuards,
        });

        if (!anyGuardEnabled) {
          yield* unregisterHarnesses;
          return yield* readSnapshotUnlocked();
        }

        if (agyActive && agyDisabled && (input.action === "install" || agyInstalled)) {
          const nextActive = cloneObject(agyActive.data);
          nextActive[HARPIA_ANTIGRAVITY_GUARD_GROUP] = buildAntigravityGuardGroup(
            paths.guardRunnerPath,
            platform,
          );
          yield* writeJsonFile(paths.antigravityHooksPath, nextActive);
          if (Object.hasOwn(agyDisabled.data, HARPIA_ANTIGRAVITY_GUARD_GROUP)) {
            const nextDisabled = cloneObject(agyDisabled.data);
            delete nextDisabled[HARPIA_ANTIGRAVITY_GUARD_GROUP];
            yield* writeJsonFile(paths.antigravityDisabledPath, nextDisabled);
          }
        }

        if (claudeFile && (input.action === "install" || claudeInstalled)) {
          const nextClaude = upsertClaudeGuardHooks(claudeFile.data, paths.guardRunnerPath);
          yield* writeJsonFile(paths.claudeSettingsPath, nextClaude);
        }

        return yield* readSnapshotUnlocked();
      }),
    );
  });

  return {
    getSnapshot,
    upsertHook,
    deleteHook,
    toggleAntigravityGroup,
    readWorkflow,
    saveWorkflow,
    deleteWorkflow,
    syncBuiltinGuards,
  } satisfies HooksWorkflowsServiceShape;
});

export const layer = Layer.effect(HooksWorkflowsService, make);
