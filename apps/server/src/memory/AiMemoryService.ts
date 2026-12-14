import {
  AiMemoryConfig,
  type AiMemoryConnectionStatus,
  AiMemoryError,
  type AiMemoryHit,
  AiMemoryManualLink,
  type AiMemoryPage,
  type AiMemoryProjectLink,
  AiMemoryProviderKind,
  type AiMemoryQueryInput,
  type AiMemoryQueryResult,
  type AiMemoryReadPageInput,
  type AiMemoryRecentInput,
  type AiMemoryRepoLink,
  type AiMemoryResolveProjectLinkInput,
  type AiMemorySetProjectLinkInput,
  type AiMemorySnapshot,
  type AiMemoryUpdateConfigInput,
  SecretReference,
} from "@harpia/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SecretResolver from "@harpia/secret-provider-core/server/SecretResolver";
import { resolveRepoLink } from "./AiMemoryAutoLink.ts";

const STORE_KEY = "ai-memory-v1";
const TOOL_TIMEOUT = Duration.seconds(15);
const MAX_MULTI_ROOT_SCAN = 32;
const SKIPPED_DIRS = new Set([
  ".git",
  ".harpia",
  "node_modules",
  "dist",
  "build",
  "release",
  ".next",
  ".turbo",
]);

const PersistedAiMemoryState = Schema.Struct({
  version: Schema.Literal(1),
  provider: AiMemoryProviderKind,
  cliBinary: Schema.String,
  httpEndpoint: Schema.NullOr(Schema.String),
  token: Schema.NullOr(Schema.String),
  tokenSecretRef: Schema.NullOr(Schema.String),
  defaultWorkspace: Schema.String,
  autoLinkEnabled: Schema.Boolean,
  manualLinks: Schema.Record(Schema.String, AiMemoryManualLink),
});
type PersistedAiMemoryState = typeof PersistedAiMemoryState.Type;

const decodePersistedState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedAiMemoryState),
);
const encodePersistedState = Schema.encodeEffect(Schema.fromJsonString(PersistedAiMemoryState));
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSecretRef = Schema.decodeUnknownOption(SecretReference);

const EMPTY_STATE: PersistedAiMemoryState = {
  version: 1,
  provider: "disabled",
  cliBinary: "ai-memory",
  httpEndpoint: null,
  token: null,
  tokenSecretRef: null,
  defaultWorkspace: "default",
  autoLinkEnabled: true,
  manualLinks: {},
};

const toPublicConfig = (state: PersistedAiMemoryState): AiMemoryConfig => ({
  provider: state.provider,
  cliBinary: state.cliBinary,
  httpEndpoint: state.httpEndpoint,
  hasToken:
    (state.token !== null && state.token.trim().length > 0) ||
    (state.tokenSecretRef !== null && state.tokenSecretRef.trim().length > 0),
  tokenSecretRef: state.tokenSecretRef,
  defaultWorkspace: state.defaultWorkspace,
  autoLinkEnabled: state.autoLinkEnabled,
  manualLinks: state.manualLinks,
});

function validateHttpEndpoint(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractHits(raw: unknown): readonly AiMemoryHit[] {
  const root = asRecord(raw);
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(root?.hits)
      ? root.hits
      : Array.isArray(root?.results)
        ? root.results
        : Array.isArray(root?.pages)
          ? root.pages
          : [];

  const hits: AiMemoryHit[] = [];
  for (const entry of items) {
    const item = asRecord(entry);
    if (item === null) continue;
    const itemPath = asString(item.path) ?? asString(item.slug) ?? asString(item.id);
    if (itemPath === null || itemPath.trim().length === 0) continue;
    hits.push({
      path: itemPath,
      title: asString(item.title) ?? itemPath,
      snippet:
        asString(item.snippet) ??
        asString(item.summary) ??
        asString(item.excerpt) ??
        asString(item.body)?.slice(0, 240) ??
        "",
      score: asNumber(item.score),
      workspace: asString(item.workspace),
      project: asString(item.project),
      updatedAt: asString(item.updated_at) ?? asString(item.updatedAt),
    });
  }
  return hits;
}

function extractPage(raw: unknown, requestedPath: string): AiMemoryPage {
  const root = asRecord(raw);
  const pageObj = asRecord(root?.page) ?? root;
  const content =
    asString(pageObj?.content) ??
    asString(pageObj?.body) ??
    asString(pageObj?.markdown) ??
    (typeof raw === "string" ? raw : "");
  return {
    path: asString(pageObj?.path) ?? requestedPath,
    title: asString(pageObj?.title) ?? requestedPath,
    content,
    workspace: asString(pageObj?.workspace),
    project: asString(pageObj?.project),
    updatedAt: asString(pageObj?.updated_at) ?? asString(pageObj?.updatedAt),
    truncated: pageObj?.truncated === true,
  };
}

function extractTotalPages(raw: unknown): number | null {
  const root = asRecord(raw);
  if (root === null) return null;
  const direct =
    asNumber(root.total_pages) ??
    asNumber(root.totalPages) ??
    asNumber(root.page_count) ??
    asNumber(root.pages);
  if (direct !== null) return Math.trunc(direct);
  const stats = asRecord(root.stats);
  if (stats !== null) {
    const nested = asNumber(stats.total_pages) ?? asNumber(stats.pages);
    if (nested !== null) return Math.trunc(nested);
  }
  return null;
}

export interface AiMemoryServiceShape {
  readonly getSnapshot: () => Effect.Effect<AiMemorySnapshot, AiMemoryError>;
  readonly updateConfig: (
    input: AiMemoryUpdateConfigInput,
  ) => Effect.Effect<AiMemorySnapshot, AiMemoryError>;
  readonly testConnection: () => Effect.Effect<AiMemoryConnectionStatus, AiMemoryError>;
  readonly setProjectLink: (
    input: AiMemorySetProjectLinkInput,
  ) => Effect.Effect<AiMemorySnapshot, AiMemoryError>;
  readonly resolveProjectLink: (
    input: AiMemoryResolveProjectLinkInput,
  ) => Effect.Effect<AiMemoryProjectLink, AiMemoryError>;
  readonly query: (input: AiMemoryQueryInput) => Effect.Effect<AiMemoryQueryResult, AiMemoryError>;
  readonly recent: (
    input: AiMemoryRecentInput,
  ) => Effect.Effect<AiMemoryQueryResult, AiMemoryError>;
  readonly readPage: (input: AiMemoryReadPageInput) => Effect.Effect<AiMemoryPage, AiMemoryError>;
}

export class AiMemoryService extends Context.Service<AiMemoryService, AiMemoryServiceShape>()(
  "harpia/memory/AiMemoryService",
) {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const secretResolverOption = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const lock = Semaphore.makeUnsafe(1);
  let lastStatus: AiMemoryConnectionStatus | null = null;

  const readState = Effect.fn("AiMemoryService.readState")(function* () {
    const raw = yield* secretStore.get(STORE_KEY).pipe(
      Effect.mapError(
        (cause) =>
          new AiMemoryError({
            code: "storage_error",
            detail: `Unable to read AI Memory configuration: ${cause.message}`,
          }),
      ),
    );
    if (Option.isNone(raw)) {
      return EMPTY_STATE;
    }
    const text = new TextDecoder().decode(raw.value);
    return yield* decodePersistedState(text).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Corrupted AI Memory state in secret store", { cause }),
      ),
      Effect.mapError(
        (cause) =>
          new AiMemoryError({
            code: "storage_error",
            detail: `Stored AI Memory configuration is corrupted: ${String(cause)}`,
          }),
      ),
    );
  });

  const writeState = Effect.fn("AiMemoryService.writeState")(function* (
    state: PersistedAiMemoryState,
  ) {
    const serialized = yield* encodePersistedState(state).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to serialize AI Memory state", { cause }),
      ),
      Effect.mapError(
        (cause) =>
          new AiMemoryError({
            code: "storage_error",
            detail: `Unable to serialize AI Memory configuration: ${String(cause)}`,
          }),
      ),
    );
    yield* secretStore.set(STORE_KEY, new TextEncoder().encode(serialized)).pipe(
      Effect.mapError(
        (cause) =>
          new AiMemoryError({
            code: "storage_error",
            detail: `Unable to persist AI Memory configuration: ${cause.message}`,
          }),
      ),
    );
  });

  const resolveBearerToken = Effect.fn("AiMemoryService.resolveBearerToken")(function* (
    state: PersistedAiMemoryState,
  ) {
    if (state.tokenSecretRef !== null && state.tokenSecretRef.trim().length > 0) {
      if (Option.isSome(secretResolverOption)) {
        const parsedRef = decodeSecretRef(state.tokenSecretRef.trim());
        if (Option.isSome(parsedRef)) {
          const [resolved] = yield* secretResolverOption.value.read([parsedRef.value]);
          if (resolved !== undefined && resolved.trim().length > 0) {
            return resolved.trim();
          }
        }
      }
    }
    return state.token !== null && state.token.trim().length > 0 ? state.token.trim() : null;
  });

  const parseJsonOrText = Effect.fn("AiMemoryService.parseJsonOrText")(function* (rawText: string) {
    const trimmed = rawText.trim();
    if (trimmed.length === 0) {
      return {} as unknown;
    }
    return yield* decodeUnknownJson(trimmed).pipe(Effect.orElseSucceed(() => trimmed as unknown));
  });

  const invokeAkitaTool = Effect.fn("AiMemoryService.invokeAkitaTool")(function* (
    state: PersistedAiMemoryState,
    tool: string,
    payload: Record<string, unknown>,
  ) {
    if (state.provider === "disabled") {
      return yield* new AiMemoryError({
        code: "disabled",
        detail: "AI Memory is disabled. Enable an Akita provider in Settings -> Tools.",
      });
    }

    if (state.provider === "akita_cli") {
      const binary = state.cliBinary.trim() || "ai-memory";
      if (/[\r\n\0]/.test(binary)) {
        return yield* new AiMemoryError({
          code: "invalid_request",
          detail: "CLI binary path contains invalid characters.",
        });
      }
      const encodedPayload = yield* encodeUnknownJson(payload).pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Failed to encode Akita CLI payload", { cause }),
        ),
        Effect.mapError(
          (cause) =>
            new AiMemoryError({
              code: "invalid_request",
              detail: `Unable to serialize Akita payload: ${String(cause)}`,
            }),
        ),
      );
      const command = ChildProcess.make(binary, ["call", tool, encodedPayload], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = yield* spawner.string(command).pipe(
        Effect.timeoutOption(TOOL_TIMEOUT),
        Effect.tapError((cause) =>
          Effect.logDebug("Akita CLI call failed", { binary, tool, cause }),
        ),
        Effect.mapError(
          (cause) =>
            new AiMemoryError({
              code: "provider_unavailable",
              detail: `Akita CLI (${binary} call ${tool}) failed: ${cause.message}`,
            }),
        ),
      );
      if (Option.isNone(output)) {
        return yield* new AiMemoryError({
          code: "provider_unavailable",
          detail: `Akita CLI (${binary} call ${tool}) timed out after 15 seconds.`,
        });
      }
      return yield* parseJsonOrText(output.value);
    }

    const endpoint = validateHttpEndpoint(state.httpEndpoint);
    if (endpoint === null) {
      return yield* new AiMemoryError({
        code: "invalid_request",
        detail: "Configure a valid http:// or https:// Akita HTTP endpoint.",
      });
    }
    const token = yield* resolveBearerToken(state);
    const bodyJson = yield* encodeUnknownJson({ tool, arguments: payload }).pipe(
      Effect.tapError((cause) => Effect.logDebug("Failed to encode Akita HTTP body", { cause })),
      Effect.mapError(
        (cause) =>
          new AiMemoryError({
            code: "invalid_request",
            detail: `Unable to serialize Akita request: ${String(cause)}`,
          }),
      ),
    );

    const request = HttpClientRequest.post(`${endpoint}/call`).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
      token === null
        ? (req) => req
        : HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
      HttpClientRequest.bodyText(bodyJson, "application/json"),
    );

    const responseOption = yield* httpClient.execute(request).pipe(
      Effect.timeoutOption(TOOL_TIMEOUT),
      Effect.tapError((cause) => Effect.logDebug("Akita HTTP call failed", { endpoint, cause })),
      Effect.mapError(
        (cause) =>
          new AiMemoryError({
            code: "provider_unavailable",
            detail: `Unable to reach Akita endpoint ${endpoint}: ${cause.message}`,
          }),
      ),
    );
    if (Option.isNone(responseOption)) {
      return yield* new AiMemoryError({
        code: "provider_unavailable",
        detail: `Akita endpoint ${endpoint} timed out after 15 seconds.`,
      });
    }
    const response = responseOption.value;
    if (response.status >= 300 && response.status < 400) {
      return yield* new AiMemoryError({
        code: "provider_unavailable",
        detail: `Akita endpoint ${endpoint} returned an unexpected redirect (${response.status}).`,
      });
    }
    const rawText = yield* response.text.pipe(
      Effect.tapError((cause) => Effect.logDebug("Failed reading Akita response body", { cause })),
      Effect.mapError(
        (cause) =>
          new AiMemoryError({
            code: "provider_unavailable",
            detail: `Failed to read Akita response: ${cause.message}`,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new AiMemoryError({
        code: response.status === 404 ? "not_found" : "provider_unavailable",
        detail: `Akita endpoint returned HTTP ${response.status}${rawText ? `: ${rawText.slice(0, 180)}` : ""}`,
      });
    }
    return yield* parseJsonOrText(rawText);
  });

  const readGitConfigForDir = Effect.fn("AiMemoryService.readGitConfigForDir")(function* (
    dirPath: string,
  ) {
    const dotGitPath = path.join(dirPath, ".git");
    if (!(yield* fs.exists(dotGitPath).pipe(Effect.orElseSucceed(() => false)))) {
      return null;
    }
    const stat = yield* fs.stat(dotGitPath).pipe(Effect.option);
    if (Option.isNone(stat)) {
      return null;
    }
    if (stat.value.type === "Directory") {
      const cfg = yield* fs.readFileString(path.join(dotGitPath, "config")).pipe(Effect.option);
      return Option.getOrNull(cfg);
    }
    const pointer = yield* fs.readFileString(dotGitPath).pipe(Effect.option);
    if (Option.isNone(pointer)) {
      return null;
    }
    const firstLine = pointer.value.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (!firstLine.startsWith("gitdir:")) {
      return null;
    }
    const gitDir = path.resolve(dirPath, firstLine.slice("gitdir:".length).trim());
    const commonDirFile = path.join(gitDir, "commondir");
    const commonDirRaw = yield* fs.readFileString(commonDirFile).pipe(Effect.option);
    const configDir =
      Option.isSome(commonDirRaw) && commonDirRaw.value.trim().length > 0
        ? path.resolve(gitDir, commonDirRaw.value.trim())
        : gitDir;
    const cfg = yield* fs.readFileString(path.join(configDir, "config")).pipe(Effect.option);
    return Option.getOrNull(cfg);
  });

  const inspectDirLink = Effect.fn("AiMemoryService.inspectDirLink")(function* (args: {
    readonly relativePath: string;
    readonly fullPath: string;
    readonly defaultWorkspace: string;
  }) {
    const tomlText = Option.getOrNull(
      yield* fs.readFileString(path.join(args.fullPath, ".ai-memory.toml")).pipe(Effect.option),
    );
    const gitConfigText = yield* readGitConfigForDir(args.fullPath);
    return resolveRepoLink({
      relativePath: args.relativePath,
      fullPath: args.fullPath,
      defaultWorkspace: args.defaultWorkspace,
      tomlText,
      gitConfigText,
    });
  });

  const getSnapshot = Effect.fn("AiMemoryService.getSnapshot")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        return {
          config: toPublicConfig(state),
          lastStatus,
        } satisfies AiMemorySnapshot;
      }),
    );
  });

  const updateConfig = Effect.fn("AiMemoryService.updateConfig")(function* (
    input: AiMemoryUpdateConfigInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        let nextEndpoint = state.httpEndpoint;
        if (input.httpEndpoint !== undefined) {
          if (input.httpEndpoint === null || input.httpEndpoint.trim().length === 0) {
            nextEndpoint = null;
          } else {
            const validated = validateHttpEndpoint(input.httpEndpoint);
            if (validated === null) {
              return yield* new AiMemoryError({
                code: "invalid_request",
                detail: "HTTP endpoint must be a valid http:// or https:// URL.",
              });
            }
            nextEndpoint = validated;
          }
        }

        let nextTokenSecretRef = state.tokenSecretRef;
        if (input.tokenSecretRef !== undefined) {
          if (input.tokenSecretRef === null || input.tokenSecretRef.trim().length === 0) {
            nextTokenSecretRef = null;
          } else {
            const trimmedRef = input.tokenSecretRef.trim();
            if (Option.isNone(decodeSecretRef(trimmedRef))) {
              return yield* new AiMemoryError({
                code: "invalid_request",
                detail: "Secret reference must be a valid vault:// or op:// reference.",
              });
            }
            nextTokenSecretRef = trimmedRef;
          }
        }

        const nextCliBinary =
          input.cliBinary === undefined ? state.cliBinary : input.cliBinary.trim() || "ai-memory";
        if (/[\r\n\0]/.test(nextCliBinary)) {
          return yield* new AiMemoryError({
            code: "invalid_request",
            detail: "CLI binary path contains invalid characters.",
          });
        }

        const connectionChanged =
          (input.provider !== undefined && input.provider !== state.provider) ||
          nextCliBinary !== state.cliBinary ||
          nextEndpoint !== state.httpEndpoint ||
          input.token !== undefined ||
          nextTokenSecretRef !== state.tokenSecretRef;

        const nextState: PersistedAiMemoryState = {
          ...state,
          provider: input.provider ?? state.provider,
          cliBinary: nextCliBinary,
          httpEndpoint: nextEndpoint,
          token: input.token === undefined ? state.token : input.token,
          tokenSecretRef: nextTokenSecretRef,
          defaultWorkspace:
            input.defaultWorkspace === undefined
              ? state.defaultWorkspace
              : input.defaultWorkspace.trim() || "default",
          autoLinkEnabled: input.autoLinkEnabled ?? state.autoLinkEnabled,
        };
        yield* writeState(nextState);
        if (connectionChanged) {
          lastStatus = null;
        }
        return {
          config: toPublicConfig(nextState),
          lastStatus,
        } satisfies AiMemorySnapshot;
      }),
    );
  });

  const testConnection = Effect.fn("AiMemoryService.testConnection")(function* () {
    const state = yield* lock.withPermits(1)(readState());
    if (state.provider === "disabled") {
      const status: AiMemoryConnectionStatus = {
        ok: false,
        provider: "disabled",
        message: "AI Memory provider is disabled.",
        latencyMs: null,
        totalPages: null,
      };
      lastStatus = status;
      return status;
    }

    const startMs = yield* Clock.currentTimeMillis;
    const outcome = yield* invokeAkitaTool(state, "memory_status", {}).pipe(Effect.result);
    const latencyMs = Math.max(0, (yield* Clock.currentTimeMillis) - startMs);

    if (outcome._tag === "Failure") {
      const status: AiMemoryConnectionStatus = {
        ok: false,
        provider: state.provider,
        message: outcome.failure.detail,
        latencyMs,
        totalPages: null,
      };
      lastStatus = status;
      return status;
    }

    const totalPages = extractTotalPages(outcome.success);
    const status: AiMemoryConnectionStatus = {
      ok: true,
      provider: state.provider,
      message:
        totalPages === null
          ? "Connected to Akita AI Memory."
          : `Connected to Akita AI Memory (${totalPages} pages indexed).`,
      latencyMs,
      totalPages,
    };
    lastStatus = status;
    return status;
  });

  const setProjectLink = Effect.fn("AiMemoryService.setProjectLink")(function* (
    input: AiMemorySetProjectLinkInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const nextManualLinks: Record<string, AiMemoryManualLink> = { ...state.manualLinks };
        if (input.workspace === null || input.project === null) {
          delete nextManualLinks[input.projectId];
        } else {
          const workspace = input.workspace.trim();
          const project = input.project.trim();
          if (workspace.length === 0 || project.length === 0) {
            return yield* new AiMemoryError({
              code: "invalid_request",
              detail: "Both workspace and project names are required for a manual link.",
            });
          }
          nextManualLinks[input.projectId] = { workspace, project };
        }
        const nextState: PersistedAiMemoryState = {
          ...state,
          manualLinks: nextManualLinks,
        };
        yield* writeState(nextState);
        return {
          config: toPublicConfig(nextState),
          lastStatus,
        } satisfies AiMemorySnapshot;
      }),
    );
  });

  const resolveProjectLink = Effect.fn("AiMemoryService.resolveProjectLink")(function* (
    input: AiMemoryResolveProjectLinkInput,
  ) {
    const state = yield* lock.withPermits(1)(readState());
    const resolvedRoot = path.resolve(input.workspaceRoot);
    const manualOverride =
      input.projectId !== undefined ? state.manualLinks[input.projectId] : undefined;

    if (!state.autoLinkEnabled) {
      if (manualOverride !== undefined) {
        return {
          projectId: input.projectId ?? null,
          workspaceRoot: resolvedRoot,
          workspace: manualOverride.workspace,
          project: manualOverride.project,
          source: "manual" as const,
          repoLinks: [],
        } satisfies AiMemoryProjectLink;
      }
      const fallback = resolveRepoLink({
        relativePath: ".",
        fullPath: resolvedRoot,
        defaultWorkspace: state.defaultWorkspace,
        tomlText: null,
        gitConfigText: null,
      });
      return {
        projectId: input.projectId ?? null,
        workspaceRoot: resolvedRoot,
        workspace: fallback.workspace,
        project: fallback.project,
        source: fallback.source,
        repoLinks: [],
      } satisfies AiMemoryProjectLink;
    }

    const rootLink = yield* inspectDirLink({
      relativePath: ".",
      fullPath: resolvedRoot,
      defaultWorkspace: state.defaultWorkspace,
    });

    const repoLinks: AiMemoryRepoLink[] = [];
    const entries = yield* fs.readDirectory(resolvedRoot).pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries.toSorted()) {
      if (repoLinks.length >= MAX_MULTI_ROOT_SCAN) break;
      if (entry.startsWith(".") || SKIPPED_DIRS.has(entry)) continue;
      const childPath = path.join(resolvedRoot, entry);
      const stat = yield* fs.stat(childPath).pipe(Effect.option);
      if (Option.isNone(stat) || stat.value.type !== "Directory") continue;
      const hasGit = yield* fs
        .exists(path.join(childPath, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      const hasToml = yield* fs
        .exists(path.join(childPath, ".ai-memory.toml"))
        .pipe(Effect.orElseSucceed(() => false));
      if (!hasGit && !hasToml) continue;
      repoLinks.push(
        yield* inspectDirLink({
          relativePath: entry,
          fullPath: childPath,
          defaultWorkspace: state.defaultWorkspace,
        }),
      );
    }

    if (manualOverride !== undefined) {
      return {
        projectId: input.projectId ?? null,
        workspaceRoot: resolvedRoot,
        workspace: manualOverride.workspace,
        project: manualOverride.project,
        source: "manual" as const,
        repoLinks,
      } satisfies AiMemoryProjectLink;
    }

    return {
      projectId: input.projectId ?? null,
      workspaceRoot: resolvedRoot,
      workspace: rootLink.workspace,
      project: rootLink.project,
      source: rootLink.source,
      repoLinks,
    } satisfies AiMemoryProjectLink;
  });

  const query = Effect.fn("AiMemoryService.query")(function* (input: AiMemoryQueryInput) {
    const state = yield* lock.withPermits(1)(readState());
    const limit = Math.min(Math.max(input.limit ?? 12, 1), 50);
    const payload: Record<string, unknown> = {
      query: input.query,
      limit,
      ...(input.global === true
        ? { global: true }
        : {
            ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
            ...(input.project === undefined ? {} : { project: input.project }),
          }),
    };
    const raw = yield* invokeAkitaTool(state, "memory_query", payload);
    return {
      hits: extractHits(raw),
      provider: state.provider,
    } satisfies AiMemoryQueryResult;
  });

  const recent = Effect.fn("AiMemoryService.recent")(function* (input: AiMemoryRecentInput) {
    const state = yield* lock.withPermits(1)(readState());
    const limit = Math.min(Math.max(input.limit ?? 15, 1), 50);
    const payload: Record<string, unknown> = {
      limit,
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      ...(input.project === undefined ? {} : { project: input.project }),
      ...(input.pathPrefix === undefined ? {} : { path_prefix: input.pathPrefix }),
    };
    const raw = yield* invokeAkitaTool(state, "memory_recent", payload);
    return {
      hits: extractHits(raw),
      provider: state.provider,
    } satisfies AiMemoryQueryResult;
  });

  const readPage = Effect.fn("AiMemoryService.readPage")(function* (input: AiMemoryReadPageInput) {
    const state = yield* lock.withPermits(1)(readState());
    const payload: Record<string, unknown> = {
      path: input.path,
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      ...(input.project === undefined ? {} : { project: input.project }),
    };
    const raw = yield* invokeAkitaTool(state, "memory_read_page", payload);
    return extractPage(raw, input.path);
  });

  return AiMemoryService.of({
    getSnapshot,
    updateConfig,
    testConnection,
    setProjectLink,
    resolveProjectLink,
    query,
    recent,
    readPage,
  });
});

export const layer = Layer.effect(AiMemoryService, make);
