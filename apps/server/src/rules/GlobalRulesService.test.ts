import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as GlobalRulesService from "./GlobalRulesService.ts";

const makeTestLayer = (baseDir: string, fakeHomeDir: string) => {
  const configProviderLayer = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      HARPIA_GLOBAL_RULES_HOME: fakeHomeDir,
    }),
  );
  const configLayer = ServerConfig.layerTest(baseDir, { prefix: "harpia-rules-test-" });
  const secretStoreLayer = ServerSecretStore.layer.pipe(
    Layer.provide(configLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const rulesLayer = GlobalRulesService.layer.pipe(
    Layer.provide(secretStoreLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(configProviderLayer),
  );
  return Layer.mergeAll(
    configLayer,
    secretStoreLayer,
    rulesLayer,
    NodeCrypto.layer,
    configProviderLayer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

describe("GlobalRulesService", () => {
  it.effect(
    "saves ~/.agents/AGENTS.md atomically, syncs all 7 targets, and renders Cursor frontmatter",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-rules-sync-" });
          const fakeHome = path.join(tempDir, "home");
          yield* fs.makeDirectory(fakeHome, { recursive: true });

          yield* Effect.gen(function* () {
            const service = yield* GlobalRulesService.GlobalRulesService;

            const initial = yield* service.getSnapshot();
            expect(initial.sourceExists).toBe(false);
            expect(initial.targets).toHaveLength(7);
            expect(initial.targets.every((t) => t.status === "missing")).toBe(true);

            const afterSave = yield* service.saveContent({
              content: "# Global Rules\nTest everything.\n",
            });
            expect(afterSave.sourceExists).toBe(true);
            expect(afterSave.targets.every((t) => t.status === "synced")).toBe(true);

            const claudeText = yield* fs.readFileString(
              path.join(fakeHome, ".claude", "CLAUDE.md"),
            );
            expect(claudeText).toBe("# Global Rules\nTest everything.\n");

            const cursorText = yield* fs.readFileString(
              path.join(fakeHome, ".cursor", "rules", "global-agents.mdc"),
            );
            expect(cursorText).toContain("alwaysApply: true");
            expect(cursorText).toContain("Test everything.");

            // Disable auto-sync on save and verify edited source leaves targets out_of_sync.
            yield* service.updatePreferences({ autoSyncOnSave: false });
            const outOfSyncSnap = yield* service.saveContent({
              content: "# Global Rules v2\nShip carefully.\n",
            });
            expect(outOfSyncSnap.targets.every((t) => t.status === "out_of_sync")).toBe(true);

            // Disable `pi` and bulk sync: 6 targets sync, `pi` remains out_of_sync.
            yield* service.updatePreferences({ targetId: "pi", enabled: false });
            const afterPartialSync = yield* service.syncTargets({});
            expect(
              afterPartialSync.targets
                .filter((t) => t.id !== "pi")
                .every((t) => t.status === "synced"),
            ).toBe(true);
            expect(afterPartialSync.targets.find((t) => t.id === "pi")?.status).toBe("out_of_sync");
          }).pipe(Effect.provide(makeTestLayer(tempDir, fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "detects external edits as conflicts, never clobbers without force, backs up before overwrite, and restores backup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-rules-conflict-" });
          const fakeHome = path.join(tempDir, "home");
          yield* fs.makeDirectory(fakeHome, { recursive: true });

          yield* Effect.gen(function* () {
            const service = yield* GlobalRulesService.GlobalRulesService;
            yield* service.saveContent({ content: "# Canonical v1\n" });

            const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
            const externalContent = "# Hand-edited Claude rule\nDo not lose me.\n";
            yield* fs.writeFileString(claudePath, externalContent);

            const detected = yield* service.getSnapshot();
            expect(detected.targets.find((t) => t.id === "claude")?.status).toBe("conflict");

            // Bulk sync or saveContent must NOT overwrite the externally edited Claude file.
            const afterBulkSave = yield* service.saveContent({ content: "# Canonical v2\n" });
            expect(afterBulkSave.targets.find((t) => t.id === "claude")?.status).toBe("conflict");
            expect(yield* fs.readFileString(claudePath)).toBe(externalContent);
            expect(afterBulkSave.targets.find((t) => t.id === "codex")?.status).toBe("synced");

            // Single-target sync without force fails cleanly with conflict.
            const conflictExit = yield* Effect.exit(
              service.syncTargets({ targetIds: ["claude"], force: false }),
            );
            expect(conflictExit._tag).toBe("Failure");
            expect(yield* fs.readFileString(claudePath)).toBe(externalContent);

            // Force sync writes `.harpia-backup` first and syncs canonical content.
            const afterForce = yield* service.syncTargets({ targetIds: ["claude"], force: true });
            const claudeTarget = afterForce.targets.find((t) => t.id === "claude");
            expect(claudeTarget?.status).toBe("synced");
            expect(claudeTarget?.hasBackup).toBe(true);
            expect(yield* fs.readFileString(claudePath)).toBe("# Canonical v2\n");
            expect(yield* fs.readFileString(`${claudePath}.harpia-backup`)).toBe(externalContent);

            // Restoring backup recovers exact original bytes.
            const afterRestore = yield* service.restoreBackup({ targetId: "claude" });
            expect(yield* fs.readFileString(claudePath)).toBe(externalContent);
            expect(afterRestore.targets.find((t) => t.id === "claude")?.status).toBe("conflict");
          }).pipe(Effect.provide(makeTestLayer(tempDir, fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("preserves symlinks pointing to source and protects foreign symlinks safely", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-rules-symlink-" });
        const fakeHome = path.join(tempDir, "home");
        const sourcePath = path.join(fakeHome, ".agents", "AGENTS.md");
        const codexPath = path.join(fakeHome, ".codex", "AGENTS.md");
        const opencodePath = path.join(fakeHome, ".config", "opencode", "AGENTS.md");
        const externalTarget = path.join(tempDir, "external.md");

        yield* fs.makeDirectory(path.dirname(sourcePath), { recursive: true });
        yield* fs.makeDirectory(path.dirname(codexPath), { recursive: true });
        yield* fs.makeDirectory(path.dirname(opencodePath), { recursive: true });
        yield* fs.writeFileString(sourcePath, "# Canonical\n");
        yield* fs.writeFileString(externalTarget, "# External linked file\n");
        yield* fs.symlink(sourcePath, codexPath);
        yield* fs.symlink(externalTarget, opencodePath);

        yield* Effect.gen(function* () {
          const service = yield* GlobalRulesService.GlobalRulesService;

          const snap = yield* service.getSnapshot();
          expect(snap.targets.find((t) => t.id === "codex")?.status).toBe("symlink");
          expect(snap.targets.find((t) => t.id === "opencode")?.status).toBe("foreign_symlink");

          // Force-syncing canonical symlink must keep it as a symlink.
          yield* service.syncTargets({ targetIds: ["codex"], force: true });
          expect(yield* fs.readLink(codexPath)).toBe(sourcePath);

          // Foreign symlink is refused without force.
          const foreignExit = yield* Effect.exit(
            service.syncTargets({ targetIds: ["opencode"], force: false }),
          );
          expect(foreignExit._tag).toBe("Failure");

          // Force sync on foreign symlink backs up target content and replaces link WITHOUT editing externalTarget!
          const afterForce = yield* service.syncTargets({ targetIds: ["opencode"], force: true });
          expect(afterForce.targets.find((t) => t.id === "opencode")?.status).toBe("synced");
          expect(afterForce.targets.find((t) => t.id === "opencode")?.hasBackup).toBe(true);
          expect(yield* fs.readFileString(externalTarget)).toBe("# External linked file\n");
          expect(yield* fs.readFileString(`${opencodePath}.harpia-backup`)).toBe(
            "# External linked file\n",
          );

          // Restoring a stale backup over an active symlink-to-source must be refused.
          yield* fs.writeFileString(`${codexPath}.harpia-backup`, "# Old codex backup\n");
          const restoreOverSymlink = yield* Effect.exit(
            service.restoreBackup({ targetId: "codex" }),
          );
          expect(restoreOverSymlink._tag).toBe("Failure");
          expect(yield* fs.readLink(codexPath)).toBe(sourcePath);

          // Oversized content above 512 KB is rejected cleanly.
          const oversizedExit = yield* Effect.exit(
            service.saveContent({ content: "x".repeat(600 * 1024) }),
          );
          expect(oversizedExit._tag).toBe("Failure");
        }).pipe(Effect.provide(makeTestLayer(tempDir, fakeHome)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});
