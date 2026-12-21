import {
  GlobalRulesError,
  type GlobalRulesRestoreBackupInput,
  type GlobalRulesSaveContentInput,
  type GlobalRulesSnapshot,
  type GlobalRulesSyncTargetsInput,
  type GlobalRulesTargetId,
  type GlobalRulesTargetState,
  type GlobalRulesTargetStatus,
  type GlobalRulesUpdatePreferencesInput,
} from "@harpia/contracts";
import * as Clock from "effect/Clock";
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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { expandHomePath } from "../os-jank.ts";

const STORE_KEY = "global-rules-sync-v1";
const BACKUP_SUFFIX = ".harpia-backup";
const MAX_GLOBAL_RULES_BYTES = 512 * 1024;
const CURSOR_FRONTMATTER =
  "---\ndescription: Global agent rules synced by Harpia\nalwaysApply: true\n---\n\n";

interface TargetDescriptor {
  readonly id: GlobalRulesTargetId;
  readonly label: string;
  readonly relativeSegments: readonly string[];
  readonly cursorMdc?: boolean;
}

const TARGET_DESCRIPTORS: readonly TargetDescriptor[] = [
  { id: "claude", label: "Claude Code", relativeSegments: [".claude", "CLAUDE.md"] },
  { id: "codex", label: "Codex", relativeSegments: [".codex", "AGENTS.md"] },
  {
    id: "cursor",
    label: "Cursor",
    relativeSegments: [".cursor", "rules", "global-agents.mdc"],
    cursorMdc: true,
  },
  { id: "antigravity", label: "Antigravity / Gemini", relativeSegments: [".gemini", "GEMINI.md"] },
  { id: "opencode", label: "OpenCode", relativeSegments: [".config", "opencode", "AGENTS.md"] },
  { id: "kiro", label: "Kiro", relativeSegments: [".kiro", "steering", "global-agents.md"] },
  { id: "pi", label: "Pi", relativeSegments: [".pi", "agent", "AGENTS.md"] },
];

const PersistedTargetMeta = Schema.Struct({
  enabled: Schema.Boolean,
  lastSyncedHash: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.String),
});
type PersistedTargetMeta = typeof PersistedTargetMeta.Type;

const PersistedGlobalRulesState = Schema.Struct({
  version: Schema.Literal(1),
  autoSyncOnSave: Schema.Boolean,
  targets: Schema.Record(Schema.String, PersistedTargetMeta),
});
type PersistedGlobalRulesState = typeof PersistedGlobalRulesState.Type;

const decodePersistedState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedGlobalRulesState),
);
const encodePersistedState = Schema.encodeEffect(Schema.fromJsonString(PersistedGlobalRulesState));

const globalRulesHomeConfig = Config.option(Config.String("HARPIA_GLOBAL_RULES_HOME"));
const globalRulesPathConfig = Config.option(Config.String("HARPIA_GLOBAL_RULES_PATH"));

const DEFAULT_TARGET_META: PersistedTargetMeta = {
  enabled: true,
  lastSyncedHash: null,
  lastSyncedAt: null,
};

const EMPTY_STATE: PersistedGlobalRulesState = {
  version: 1,
  autoSyncOnSave: true,
  targets: {},
};

const isoFromMillis = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

function renderTargetRulesContent(targetId: GlobalRulesTargetId, sourceContent: string): string {
  const descriptor = TARGET_DESCRIPTORS.find((item) => item.id === targetId);
  if (!descriptor?.cursorMdc) {
    return sourceContent;
  }
  if (sourceContent.startsWith("---\n") || sourceContent.startsWith("---\r\n")) {
    return sourceContent;
  }
  return `${CURSOR_FRONTMATTER}${sourceContent}`;
}

export interface GlobalRulesServiceShape {
  readonly getSnapshot: () => Effect.Effect<GlobalRulesSnapshot, GlobalRulesError>;
  readonly saveContent: (
    input: GlobalRulesSaveContentInput,
  ) => Effect.Effect<GlobalRulesSnapshot, GlobalRulesError>;
  readonly syncTargets: (
    input: GlobalRulesSyncTargetsInput,
  ) => Effect.Effect<GlobalRulesSnapshot, GlobalRulesError>;
  readonly updatePreferences: (
    input: GlobalRulesUpdatePreferencesInput,
  ) => Effect.Effect<GlobalRulesSnapshot, GlobalRulesError>;
  readonly restoreBackup: (
    input: GlobalRulesRestoreBackupInput,
  ) => Effect.Effect<GlobalRulesSnapshot, GlobalRulesError>;
}

export class GlobalRulesService extends Context.Service<
  GlobalRulesService,
  GlobalRulesServiceShape
>()("harpia/rules/GlobalRulesService") {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;
  const defaultHomeDir = yield* expandHomePath("~");
  const lock = Semaphore.makeUnsafe(1);

  const hashText = Effect.fn("GlobalRulesService.hashText")(function* (text: string) {
    const bytes = new TextEncoder().encode(text);
    return yield* digester.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));
  });

  const resolvePaths = Effect.fn("GlobalRulesService.resolvePaths")(function* () {
    const configuredHome = yield* globalRulesHomeConfig.pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const homeDir = Option.isSome(configuredHome)
      ? path.resolve(configuredHome.value)
      : defaultHomeDir;

    const configuredSource = yield* globalRulesPathConfig.pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const sourcePath = Option.isSome(configuredSource)
      ? path.resolve(configuredSource.value)
      : path.join(homeDir, ".agents", "AGENTS.md");

    return { homeDir, sourcePath };
  });

  const readState = Effect.fn("GlobalRulesService.readState")(function* () {
    const raw = yield* secretStore.get(STORE_KEY).pipe(
      Effect.mapError(
        (cause) =>
          new GlobalRulesError({
            code: "storage_error",
            detail: `Unable to read global rules sync state: ${cause.message}`,
          }),
      ),
    );
    if (Option.isNone(raw)) {
      return EMPTY_STATE;
    }
    const text = new TextDecoder().decode(raw.value);
    return yield* decodePersistedState(text).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Corrupted global rules sync state in secret store", { cause }),
      ),
      Effect.mapError(
        (cause) =>
          new GlobalRulesError({
            code: "storage_error",
            detail: `Stored global rules sync state is corrupted: ${String(cause)}`,
          }),
      ),
    );
  });

  const writeState = Effect.fn("GlobalRulesService.writeState")(function* (
    state: PersistedGlobalRulesState,
  ) {
    const serialized = yield* encodePersistedState(state).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to serialize global rules sync state", { cause }),
      ),
      Effect.mapError(
        (cause) =>
          new GlobalRulesError({
            code: "storage_error",
            detail: `Unable to serialize global rules sync state: ${String(cause)}`,
          }),
      ),
    );
    yield* secretStore.set(STORE_KEY, new TextEncoder().encode(serialized)).pipe(
      Effect.mapError(
        (cause) =>
          new GlobalRulesError({
            code: "storage_error",
            detail: `Unable to persist global rules sync state: ${cause.message}`,
          }),
      ),
    );
  });

  const writeFileAtomic = Effect.fn("GlobalRulesService.writeFileAtomic")(function* (
    filePath: string,
    contents: string,
  ) {
    const dir = path.dirname(filePath);
    yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to create parent directory for rules file", { dir, cause }),
      ),
      Effect.mapError(
        (cause) =>
          new GlobalRulesError({
            code: "storage_error",
            detail: `Unable to create directory ${dir}: ${cause.message}`,
          }),
      ),
    );

    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    const tempPath = `${filePath}.harpia-${uuid}.tmp`;
    yield* Effect.gen(function* () {
      yield* fs.writeFileString(tempPath, contents);
      yield* fs.chmod(tempPath, 0o644).pipe(Effect.ignore);
      yield* fs.rename(tempPath, filePath);
    }).pipe(
      Effect.tapError((cause) =>
        fs
          .remove(tempPath)
          .pipe(
            Effect.ignore,
            Effect.andThen(
              Effect.logWarning("Failed atomic write for global rules file", { filePath, cause }),
            ),
          ),
      ),
      Effect.mapError(
        (cause) =>
          new GlobalRulesError({
            code: "storage_error",
            detail: `Unable to write ${filePath}: ${cause.message}`,
          }),
      ),
    );
  });

  const targetMetaOf = (
    state: PersistedGlobalRulesState,
    id: GlobalRulesTargetId,
  ): PersistedTargetMeta => state.targets[id] ?? DEFAULT_TARGET_META;

  const inspectTarget = Effect.fn("GlobalRulesService.inspectTarget")(function* (args: {
    readonly descriptor: TargetDescriptor;
    readonly homeDir: string;
    readonly sourcePath: string;
    readonly sourceContent: string;
    readonly meta: PersistedTargetMeta;
  }) {
    const targetPath = path.join(args.homeDir, ...args.descriptor.relativeSegments);
    const backupPath = `${targetPath}${BACKUP_SUFFIX}`;
    const hasBackup = yield* fs.exists(backupPath).pipe(Effect.orElseSucceed(() => false));
    const expectedContent = renderTargetRulesContent(args.descriptor.id, args.sourceContent);
    const expectedHash = yield* hashText(expectedContent);

    const linkTargetOption = yield* fs.readLink(targetPath).pipe(Effect.option);
    if (Option.isSome(linkTargetOption)) {
      const resolvedLink = path.resolve(path.dirname(targetPath), linkTargetOption.value);
      const canonicalSource = yield* fs
        .realPath(args.sourcePath)
        .pipe(Effect.orElseSucceed(() => path.resolve(args.sourcePath)));
      const canonicalLink = yield* fs
        .realPath(resolvedLink)
        .pipe(Effect.orElseSucceed(() => resolvedLink));
      const pointsToSource = canonicalLink === canonicalSource;
      const currentText = yield* fs.readFileString(targetPath).pipe(Effect.option);
      const currentHash = Option.isSome(currentText) ? yield* hashText(currentText.value) : null;
      return {
        id: args.descriptor.id,
        label: args.descriptor.label,
        path: targetPath,
        enabled: args.meta.enabled,
        status: pointsToSource ? ("symlink" as const) : ("foreign_symlink" as const),
        hasBackup,
        lastSyncedAt: args.meta.lastSyncedAt,
        lastSyncedHash: args.meta.lastSyncedHash,
        currentHash,
      } satisfies GlobalRulesTargetState;
    }

    const exists = yield* fs.exists(targetPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return {
        id: args.descriptor.id,
        label: args.descriptor.label,
        path: targetPath,
        enabled: args.meta.enabled,
        status: "missing" as const,
        hasBackup,
        lastSyncedAt: args.meta.lastSyncedAt,
        lastSyncedHash: args.meta.lastSyncedHash,
        currentHash: null,
      } satisfies GlobalRulesTargetState;
    }

    const currentContent = yield* fs.readFileString(targetPath).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to read global rules target file", { targetPath, cause }),
      ),
      Effect.mapError(
        (cause) =>
          new GlobalRulesError({
            code: "storage_error",
            detail: `Unable to read ${targetPath}: ${cause.message}`,
          }),
      ),
    );
    const currentHash = yield* hashText(currentContent);

    let status: GlobalRulesTargetStatus;
    if (currentHash === expectedHash) {
      status = "synced";
    } else if (args.meta.lastSyncedHash !== null && currentHash === args.meta.lastSyncedHash) {
      status = "out_of_sync";
    } else {
      status = "conflict";
    }

    return {
      id: args.descriptor.id,
      label: args.descriptor.label,
      path: targetPath,
      enabled: args.meta.enabled,
      status,
      hasBackup,
      lastSyncedAt: args.meta.lastSyncedAt,
      lastSyncedHash: args.meta.lastSyncedHash,
      currentHash,
    } satisfies GlobalRulesTargetState;
  });

  const buildSnapshotUnlocked = Effect.fn("GlobalRulesService.buildSnapshotUnlocked")(function* (
    state: PersistedGlobalRulesState,
  ) {
    const { homeDir, sourcePath } = yield* resolvePaths();
    const sourceExists = yield* fs.exists(sourcePath).pipe(Effect.orElseSucceed(() => false));
    const content = sourceExists
      ? yield* fs.readFileString(sourcePath).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to read global rules source file", { sourcePath, cause }),
          ),
          Effect.mapError(
            (cause) =>
              new GlobalRulesError({
                code: "storage_error",
                detail: `Unable to read ${sourcePath}: ${cause.message}`,
              }),
          ),
        )
      : "";
    const sourceHash = yield* hashText(content);

    const targets = yield* Effect.forEach(TARGET_DESCRIPTORS, (descriptor) =>
      inspectTarget({
        descriptor,
        homeDir,
        sourcePath,
        sourceContent: content,
        meta: targetMetaOf(state, descriptor.id),
      }),
    );

    return {
      sourcePath,
      sourceExists,
      content,
      sourceHash,
      autoSyncOnSave: state.autoSyncOnSave,
      targets,
    } satisfies GlobalRulesSnapshot;
  });

  const syncTargetsUnlocked = Effect.fn("GlobalRulesService.syncTargetsUnlocked")(function* (args: {
    readonly state: PersistedGlobalRulesState;
    readonly targetIds?: readonly GlobalRulesTargetId[] | undefined;
    readonly force: boolean;
    readonly failOnConflict: boolean;
  }) {
    const { homeDir, sourcePath } = yield* resolvePaths();
    const sourceExists = yield* fs.exists(sourcePath).pipe(Effect.orElseSucceed(() => false));
    const sourceContent = sourceExists
      ? yield* fs.readFileString(sourcePath).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to read global rules source during sync", {
              sourcePath,
              cause,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new GlobalRulesError({
                code: "storage_error",
                detail: `Unable to read ${sourcePath}: ${cause.message}`,
              }),
          ),
        )
      : "";

    const nowIso = isoFromMillis(yield* Clock.currentTimeMillis);
    const nextTargetsRecord: Record<string, PersistedTargetMeta> = { ...args.state.targets };
    const selectedDescriptors =
      args.targetIds !== undefined
        ? TARGET_DESCRIPTORS.filter((item) => args.targetIds!.includes(item.id))
        : TARGET_DESCRIPTORS.filter((item) => targetMetaOf(args.state, item.id).enabled);

    for (const descriptor of selectedDescriptors) {
      const meta = targetMetaOf(args.state, descriptor.id);
      const inspected = yield* inspectTarget({
        descriptor,
        homeDir,
        sourcePath,
        sourceContent,
        meta,
      });

      if (inspected.status === "symlink") {
        // Preserve symlinks pointing to canonical `~/.agents/AGENTS.md` untouched.
        continue;
      }

      const expectedContent = renderTargetRulesContent(descriptor.id, sourceContent);
      const expectedHash = yield* hashText(expectedContent);

      if (inspected.status === "synced") {
        nextTargetsRecord[descriptor.id] = {
          enabled: meta.enabled,
          lastSyncedHash: expectedHash,
          lastSyncedAt: meta.lastSyncedAt ?? nowIso,
        };
        continue;
      }

      if (
        (inspected.status === "conflict" || inspected.status === "foreign_symlink") &&
        !args.force
      ) {
        if (args.failOnConflict) {
          return yield* new GlobalRulesError({
            code: "conflict",
            detail: `${descriptor.label} (${inspected.path}) was modified externally or is a custom symlink. Pass force=true to back it up and overwrite.`,
          });
        }
        continue;
      }

      if (inspected.status === "conflict" || inspected.status === "foreign_symlink") {
        // Always write a backup before replacing externally edited content or a foreign symlink.
        const existingContent = yield* fs.readFileString(inspected.path).pipe(Effect.option);
        if (Option.isSome(existingContent)) {
          yield* writeFileAtomic(`${inspected.path}${BACKUP_SUFFIX}`, existingContent.value);
        }
        if (inspected.status === "foreign_symlink") {
          yield* fs.remove(inspected.path).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to unlink foreign symlink before force sync", {
                path: inspected.path,
                cause,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new GlobalRulesError({
                  code: "storage_error",
                  detail: `Unable to replace symlink ${inspected.path}: ${cause.message}`,
                }),
            ),
          );
        }
      }

      yield* writeFileAtomic(inspected.path, expectedContent);
      nextTargetsRecord[descriptor.id] = {
        enabled: meta.enabled,
        lastSyncedHash: expectedHash,
        lastSyncedAt: nowIso,
      };
    }

    const nextState: PersistedGlobalRulesState = {
      ...args.state,
      targets: nextTargetsRecord,
    };
    yield* writeState(nextState);
    return nextState;
  });

  const getSnapshot = Effect.fn("GlobalRulesService.getSnapshot")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        return yield* buildSnapshotUnlocked(state);
      }),
    );
  });

  const saveContent = Effect.fn("GlobalRulesService.saveContent")(function* (
    input: GlobalRulesSaveContentInput,
  ) {
    const byteLength = new TextEncoder().encode(input.content).byteLength;
    if (byteLength > MAX_GLOBAL_RULES_BYTES) {
      return yield* new GlobalRulesError({
        code: "invalid_request",
        detail: `Global rules content exceeds the ${MAX_GLOBAL_RULES_BYTES / 1024} KB safety limit.`,
      });
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const { sourcePath } = yield* resolvePaths();
        yield* writeFileAtomic(sourcePath, input.content);
        const shouldSync = input.syncTargets ?? state.autoSyncOnSave;
        const nextState = shouldSync
          ? yield* syncTargetsUnlocked({
              state,
              force: input.force === true,
              failOnConflict: false,
            })
          : state;
        return yield* buildSnapshotUnlocked(nextState);
      }),
    );
  });

  const syncTargets = Effect.fn("GlobalRulesService.syncTargets")(function* (
    input: GlobalRulesSyncTargetsInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const nextState = yield* syncTargetsUnlocked({
          state,
          targetIds: input.targetIds,
          force: input.force === true,
          failOnConflict: input.targetIds !== undefined && input.targetIds.length === 1,
        });
        return yield* buildSnapshotUnlocked(nextState);
      }),
    );
  });

  const updatePreferences = Effect.fn("GlobalRulesService.updatePreferences")(function* (
    input: GlobalRulesUpdatePreferencesInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const nextTargets: Record<string, PersistedTargetMeta> = { ...state.targets };
        if (input.targetId !== undefined && input.enabled !== undefined) {
          const existing = targetMetaOf(state, input.targetId);
          nextTargets[input.targetId] = {
            ...existing,
            enabled: input.enabled,
          };
        }
        const nextState: PersistedGlobalRulesState = {
          ...state,
          autoSyncOnSave: input.autoSyncOnSave ?? state.autoSyncOnSave,
          targets: nextTargets,
        };
        yield* writeState(nextState);
        return yield* buildSnapshotUnlocked(nextState);
      }),
    );
  });

  const restoreBackup = Effect.fn("GlobalRulesService.restoreBackup")(function* (
    input: GlobalRulesRestoreBackupInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const descriptor = TARGET_DESCRIPTORS.find((item) => item.id === input.targetId);
        if (descriptor === undefined) {
          return yield* new GlobalRulesError({
            code: "invalid_request",
            detail: `Unknown global rules target "${input.targetId}".`,
          });
        }
        const { homeDir, sourcePath } = yield* resolvePaths();
        const targetPath = path.join(homeDir, ...descriptor.relativeSegments);
        const backupPath = `${targetPath}${BACKUP_SUFFIX}`;
        const existingLink = yield* fs.readLink(targetPath).pipe(Effect.option);
        if (Option.isSome(existingLink)) {
          const resolvedLink = path.resolve(path.dirname(targetPath), existingLink.value);
          const canonicalSource = yield* fs
            .realPath(sourcePath)
            .pipe(Effect.orElseSucceed(() => path.resolve(sourcePath)));
          const canonicalLink = yield* fs
            .realPath(resolvedLink)
            .pipe(Effect.orElseSucceed(() => resolvedLink));
          if (canonicalLink === canonicalSource) {
            return yield* new GlobalRulesError({
              code: "conflict",
              detail: `${descriptor.label} (${targetPath}) is currently symlinked to ${sourcePath}. Remove the symlink manually before restoring a backup.`,
            });
          }
        }
        const hasBackup = yield* fs.exists(backupPath).pipe(Effect.orElseSucceed(() => false));
        if (!hasBackup) {
          return yield* new GlobalRulesError({
            code: "not_found",
            detail: `No backup exists for ${descriptor.label} at ${backupPath}.`,
          });
        }
        const backupContent = yield* fs.readFileString(backupPath).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to read global rules backup file", { backupPath, cause }),
          ),
          Effect.mapError(
            (cause) =>
              new GlobalRulesError({
                code: "storage_error",
                detail: `Unable to read backup ${backupPath}: ${cause.message}`,
              }),
          ),
        );
        yield* writeFileAtomic(targetPath, backupContent);
        const existing = targetMetaOf(state, descriptor.id);
        const nextState: PersistedGlobalRulesState = {
          ...state,
          targets: {
            ...state.targets,
            [descriptor.id]: {
              ...existing,
              lastSyncedHash: null,
              lastSyncedAt: null,
            },
          },
        };
        yield* writeState(nextState);
        return yield* buildSnapshotUnlocked(nextState);
      }),
    );
  });

  return GlobalRulesService.of({
    getSnapshot,
    saveContent,
    syncTargets,
    updatePreferences,
    restoreBackup,
  });
});

export const layer = Layer.effect(GlobalRulesService, make);
