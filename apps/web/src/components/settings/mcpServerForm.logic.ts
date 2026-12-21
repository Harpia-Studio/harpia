import {
  McpServerName,
  suggestMcpServerName,
  type McpServerConfig,
  type McpServerTransport,
  type McpServerVariable,
} from "@harpia/contracts";
import { fromLenientJson } from "@harpia/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { isWebUrl } from "../../browser/webUrl";

/** An environment variable or header being edited. */
export interface McpVariableDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** The name the environment saved its secret value under; the value isn't sent to clients. */
  readonly savedAs?: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly kind: "stdio" | "http";
  readonly command: string;
  /** One argument per line, so an argument can hold spaces. */
  readonly args: string;
  /** The saved arguments, kept exactly while the text above is unchanged. */
  readonly savedArgs?: ReadonlyArray<string>;
  readonly url: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
  /** A client registered with the server's sign-in, for servers that don't register one. */
  readonly oauth: McpOAuthDraft;
}

export interface McpOAuthDraft {
  /** Manual registration: the user's own client. Off, Harpia registers one itself. */
  readonly manual: boolean;
  readonly clientId: string;
  /** Typed here; empty keeps a saved one. */
  readonly clientSecret: string;
  /** The environment holds a secret for this client, which clients never see. */
  readonly secretSaved: boolean;
  readonly issuer: string;
  readonly tokenEndpoint: string;
}

let nextVariableId = 0;
export const newVariableDraft = (): McpVariableDraft => ({
  id: nextVariableId++,
  name: "",
  value: "",
  sensitive: true,
});

export function draftOf(name: string, transport?: McpServerTransport): McpServerDraft {
  const variables = (
    transport === undefined ? [] : transport.type === "stdio" ? transport.env : transport.headers
  ).map((variable) => ({
    id: nextVariableId++,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted === true ? { savedAs: variable.name } : {}),
  }));
  return {
    name,
    kind: transport?.type ?? "stdio",
    command: transport?.type === "stdio" ? transport.command : "",
    args: transport?.type === "stdio" ? transport.args.join("\n") : "",
    ...(transport?.type === "stdio" ? { savedArgs: transport.args } : {}),
    url: transport?.type === "http" ? transport.url : "",
    variables,
    oauth: oauthDraftOf(transport?.type === "http" ? transport.oauth : undefined),
  };
}

function oauthDraftOf(
  oauth: Extract<McpServerTransport, { type: "http" }>["oauth"] | undefined,
): McpOAuthDraft {
  return {
    manual: oauth !== undefined,
    clientId: oauth?.clientId ?? "",
    clientSecret:
      oauth?.clientSecret?.valueRedacted === true ? "" : (oauth?.clientSecret?.value ?? ""),
    secretSaved: oauth?.clientSecret?.valueRedacted === true,
    issuer: oauth?.issuer ?? "",
    tokenEndpoint: oauth?.tokenEndpoint ?? "",
  };
}

/** A saved secret the user hasn't replaced: the server keeps it when it comes back empty. */
export const keepsSavedValue = (variable: McpVariableDraft) =>
  variable.savedAs !== undefined && variable.value.length === 0;

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "invalid" | "taken" }
  | { readonly field: "command" | "url"; readonly reason: "missing" | "invalid" }
  | {
      readonly field: "issuer" | "tokenEndpoint" | "clientId";
      readonly reason: "invalid" | "missing";
    }
  | {
      readonly field: "variable";
      readonly id: number;
      readonly reason: "name" | "duplicate" | "value";
    };

const isServerName = Schema.is(McpServerName);
const VARIABLE_NAME = /^[^\s=:]+$/;
// The server expands `${NAME}`, `${NAME:-default}` and `${env:NAME}` when a session starts.
const ENVIRONMENT_REFERENCE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g;

/** Whether `url` is an http(s) URL once expanded. A leading reference can supply the scheme. */
function isHttpUrl(url: string) {
  if (url.search(ENVIRONMENT_REFERENCE) === 0) return true;
  // A port needs digits, but a numeric last host label (`mcp.0`) is parsed as a bad IPv4.
  const filled = url.replace(ENVIRONMENT_REFERENCE, (_, offset: number) =>
    /:\d*$/.test(url.slice(0, offset)) ? "0" : "x",
  );
  return isWebUrl(filled);
}

/** The first thing stopping a save, if any. `taken` holds the other servers' names. */
export function draftProblem(
  draft: McpServerDraft,
  taken: ReadonlySet<string>,
): McpServerDraftProblem | undefined {
  const name = draft.name.trim();
  if (!isServerName(name)) return { field: "name", reason: "invalid" };
  if (taken.has(name)) return { field: "name", reason: "taken" };
  if (draft.kind === "stdio" && draft.command.trim().length === 0) {
    return { field: "command", reason: "missing" };
  }
  if (draft.kind === "http") {
    const url = draft.url.trim();
    if (url.length === 0) return { field: "url", reason: "missing" };
    if (!isHttpUrl(url)) return { field: "url", reason: "invalid" };
    const { oauth } = draft;
    if (oauth.manual) {
      if (oauth.clientId.trim().length === 0) return { field: "clientId", reason: "missing" };
      for (const field of ["issuer", "tokenEndpoint"] as const) {
        const value = oauth[field].trim();
        if (value.length === 0) continue;
        if (!isWebUrl(value)) return { field, reason: "invalid" };
      }
    }
  }
  const seen = new Set<string>();
  for (const variable of draft.variables) {
    const variableName = variable.name.trim();
    if (!VARIABLE_NAME.test(variableName)) {
      return { field: "variable", id: variable.id, reason: "name" };
    }
    const key = draft.kind === "http" ? variableName.toLowerCase() : variableName;
    if (seen.has(key)) return { field: "variable", id: variable.id, reason: "duplicate" };
    seen.add(key);
    if (variable.value.length === 0 && variable.sensitive && !keepsSavedValue(variable)) {
      return { field: "variable", id: variable.id, reason: "value" };
    }
  }
  return undefined;
}

function variableOf(serverName: string, variable: McpVariableDraft): McpServerVariable {
  const name = variable.name.trim();
  const { savedAs } = variable;
  if (savedAs === undefined || variable.value.length > 0) {
    return { name, value: variable.value, sensitive: variable.sensitive };
  }
  return {
    name,
    value: "",
    sensitive: true,
    valueRedacted: true,
    // A renamed variable tells the server where its secret was saved, so the save moves it.
    ...(savedAs === name ? {} : { storedAs: { server: serverName, variable: savedAs } }),
  };
}

/** The registered client, or none: Harpia then registers one itself when the server allows it. */
function oauthOf(oauth: McpOAuthDraft): Extract<McpServerTransport, { type: "http" }>["oauth"] {
  const clientId = oauth.clientId.trim();
  if (!oauth.manual || clientId.length === 0) return undefined;
  const clientSecret =
    oauth.clientSecret.length > 0
      ? { value: oauth.clientSecret, sensitive: true }
      : oauth.secretSaved
        ? { value: "", sensitive: true, valueRedacted: true }
        : undefined;
  return {
    clientId,
    ...(oauth.issuer.trim().length === 0 ? {} : { issuer: oauth.issuer.trim() }),
    ...(oauth.tokenEndpoint.trim().length === 0
      ? {}
      : { tokenEndpoint: oauth.tokenEndpoint.trim() }),
    ...(clientSecret === undefined ? {} : { clientSecret }),
  };
}

/** The config to save. `previous` is the server being edited: its on/off switch carries over. */
export function configOf(draft: McpServerDraft, previous?: McpServerConfig): McpServerConfig {
  const savedUnder = draft.name.trim();
  const variables = draft.variables.map((variable) => variableOf(savedUnder, variable));
  const transport: McpServerTransport =
    draft.kind === "stdio"
      ? {
          type: "stdio",
          command: draft.command.trim(),
          // Lines can't hold an empty argument or a line break, so untouched ones stay as saved.
          args:
            draft.savedArgs !== undefined && draft.args === draft.savedArgs.join("\n")
              ? draft.savedArgs
              : draft.args.split("\n").filter((arg) => arg.trim().length > 0),
          env: variables,
        }
      : {
          type: "http",
          url: draft.url.trim(),
          headers: variables,
          ...(() => {
            const oauth = oauthOf(draft.oauth);
            return oauth === undefined ? {} : { oauth };
          })(),
        };
  return { enabled: previous?.enabled ?? true, transport };
}

export interface ParsedMcpJsonServer {
  readonly name: string;
  readonly originalName: string;
  readonly config: McpServerConfig;
  readonly variableCount: number;
}

export type McpJsonImportError =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid-json"; readonly detail: string }
  | { readonly kind: "not-object" }
  | { readonly kind: "no-servers" }
  | {
      readonly kind: "invalid-server";
      readonly name: string;
      readonly reason: "not-object" | "missing-transport" | "invalid-url" | "unsupported-sse";
    };

export type McpJsonImportResult =
  | { readonly ok: true; readonly servers: ReadonlyArray<ParsedMcpJsonServer> }
  | { readonly ok: false; readonly error: McpJsonImportError };

const EXACT_ENV_REFERENCE = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;
const decodeLenientJson = Schema.decodeExit(fromLenientJson(Schema.Unknown));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseVariableMap(raw: unknown): ReadonlyArray<McpServerVariable> {
  if (!isRecord(raw)) return [];
  const variables: Array<McpServerVariable> = [];
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!VARIABLE_NAME.test(key)) continue;
    if (typeof rawVal !== "string" && typeof rawVal !== "number" && typeof rawVal !== "boolean") {
      continue;
    }
    const value = String(rawVal);
    // Default imported literals to sensitive (matching newVariableDraft); only pure env refs stay plain.
    const sensitive = !EXACT_ENV_REFERENCE.test(value.trim());
    variables.push({ name: key, value, sensitive });
  }
  return variables;
}

function extractEntryUrl(obj: Record<string, unknown>): string {
  for (const key of ["url", "serverUrl", "httpUrl"] as const) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "";
}

function splitCommandTokens(command: string): ReadonlyArray<string> {
  const tokens: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function looksLikeSingleServer(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.command === "string" ||
    typeof obj.url === "string" ||
    typeof obj.serverUrl === "string" ||
    typeof obj.httpUrl === "string"
  );
}

function inferSingleServerName(obj: Record<string, unknown>): string {
  if (typeof obj.name === "string" && obj.name.trim().length > 0) {
    return obj.name.trim();
  }
  const url = extractEntryUrl(obj);
  if (url.length > 0) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, "").split(".")[0];
      if (host && host.length > 0) return host;
    } catch {
      // Ignore unparseable URL when inferring fallback name.
    }
  }
  if (typeof obj.command === "string" && obj.command.trim().length > 0) {
    const trimmedCommand = obj.command.trim();
    const executable = /\s/.test(trimmedCommand)
      ? (splitCommandTokens(trimmedCommand)[0] ?? trimmedCommand)
      : trimmedCommand;
    const leaf = executable.split(/[\\/]/).at(-1);
    if (leaf && leaf.length > 0) return leaf;
  }
  return "mcp-server";
}

function parseSingleServerEntry(
  rawName: string,
  entry: unknown,
  usedNames: Set<string>,
):
  | { readonly ok: true; readonly server: ParsedMcpJsonServer }
  | { readonly ok: false; readonly error: McpJsonImportError } {
  if (!isRecord(entry)) {
    return {
      ok: false,
      error: { kind: "invalid-server", name: rawName, reason: "not-object" },
    };
  }
  const rawType = typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
  const rawTransport =
    typeof entry.transport === "string" ? entry.transport.trim().toLowerCase() : "";
  if (rawType === "sse" || rawTransport === "sse") {
    return {
      ok: false,
      error: { kind: "invalid-server", name: rawName, reason: "unsupported-sse" },
    };
  }
  const enabled = entry.enabled !== false && entry.disabled !== true;
  const command = typeof entry.command === "string" ? entry.command.trim() : "";
  const url = extractEntryUrl(entry);

  let transport: McpServerTransport;
  let variableCount: number;

  if (command.length > 0) {
    const rawArgs = Array.isArray(entry.args)
      ? entry.args.flatMap((item) =>
          typeof item === "string" || typeof item === "number" || typeof item === "boolean"
            ? [String(item)]
            : [],
        )
      : [];
    let resolvedCommand = command;
    let args = rawArgs;
    if (args.length === 0 && /\s/.test(command)) {
      const tokens = splitCommandTokens(command);
      if (tokens.length > 0) {
        resolvedCommand = tokens[0]!;
        args = tokens.slice(1);
      }
    }
    const env = parseVariableMap(entry.env);
    transport = { type: "stdio", command: resolvedCommand, args, env };
    variableCount = env.length;
  } else if (url.length > 0) {
    if (!isHttpUrl(url)) {
      return {
        ok: false,
        error: { kind: "invalid-server", name: rawName, reason: "invalid-url" },
      };
    }
    const headers = parseVariableMap(entry.headers);
    transport = { type: "http", url, headers };
    variableCount = headers.length;
  } else {
    return {
      ok: false,
      error: { kind: "invalid-server", name: rawName, reason: "missing-transport" },
    };
  }

  const trimmedName = rawName.trim();
  const normalizedName =
    isServerName(trimmedName) && !usedNames.has(trimmedName)
      ? trimmedName
      : suggestMcpServerName(trimmedName, usedNames);
  usedNames.add(normalizedName);

  return {
    ok: true,
    server: {
      name: normalizedName,
      originalName: rawName,
      config: { enabled, transport },
      variableCount,
    },
  };
}

/**
 * Parses pasted JSON/JSONC MCP configurations in any of the common formats:
 * `{ "mcpServers": { ... } }`, `{ "mcp": { ... } }`, a single server object,
 * or a bare `{ "name": { ... } }` map.
 */
export function parseMcpJsonImport(
  rawText: string,
  existingNames: ReadonlySet<string>,
): McpJsonImportResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: { kind: "empty" } };
  }

  const decoded = decodeLenientJson(trimmed);
  if (Exit.isFailure(decoded)) {
    const error = Cause.squash(decoded.cause);
    return {
      ok: false,
      error: {
        kind: "invalid-json",
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
  const parsed = decoded.value;

  if (!isRecord(parsed)) {
    return { ok: false, error: { kind: "not-object" } };
  }

  let entries: ReadonlyArray<readonly [string, unknown]>;
  if (isRecord(parsed.mcpServers)) {
    entries = Object.entries(parsed.mcpServers);
  } else if (isRecord(parsed.mcp)) {
    entries = Object.entries(parsed.mcp);
  } else if (looksLikeSingleServer(parsed)) {
    entries = [[inferSingleServerName(parsed), parsed]];
  } else {
    entries = Object.entries(parsed);
  }

  if (entries.length === 0) {
    return { ok: false, error: { kind: "no-servers" } };
  }

  const usedNames = new Set(existingNames);
  const servers: Array<ParsedMcpJsonServer> = [];
  for (const [rawName, entry] of entries) {
    const result = parseSingleServerEntry(rawName, entry, usedNames);
    if (!result.ok) return result;
    servers.push(result.server);
  }

  return { ok: true, servers };
}
