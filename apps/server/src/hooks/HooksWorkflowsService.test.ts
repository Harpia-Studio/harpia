import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { isHooksWorkflowsError } from "@harpia/contracts";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HooksWorkflowsService from "./HooksWorkflowsService.ts";

const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const makeTestLayer = (fakeHomeDir: string) => {
  const configProviderLayer = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      HARPIA_HOOKS_WORKFLOWS_HOME: fakeHomeDir,
    }),
  );
  const serviceLayer = HooksWorkflowsService.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(configProviderLayer),
  );
  return Layer.mergeAll(serviceLayer, NodeCrypto.layer, configProviderLayer).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
};

describe("HooksWorkflowsService", () => {
  it.effect(
    "parses Antigravity matcher & direct-command hooks, rejects args, and enforces direct format on SessionStart",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-agy-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "orca-file-protection": {
                  PreToolUse: [
                    {
                      matcher: "*",
                      hooks: [{ type: "command", command: "orca-guard.mjs", timeout: 5 }],
                    },
                  ],
                },
                "ai-memory": {
                  SessionStart: [
                    { type: "command", command: "ai-memory hook --event session-start" },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;
            const snap = yield* service.getSnapshot();

            expect(snap.antigravity.exists).toBe(true);
            expect(snap.antigravity.parseError).toBeNull();
            expect(snap.antigravityGroups).toHaveLength(2);
            expect(snap.hooks).toHaveLength(2);

            const orcaGroup = snap.antigravityGroups.find((g) => g.name === "orca-file-protection");
            expect(orcaGroup?.origin).toBe("system");
            expect(orcaGroup?.systemSource).toBe("orca");

            const sessionHook = snap.hooks.find((h) => h.event === "SessionStart");
            expect(sessionHook?.format).toBe("direct_command");
            expect(sessionHook?.origin).toBe("system");
            expect(sessionHook?.systemSource).toBe("ai-memory");

            // Reject args on Antigravity
            const badArgs = yield* Effect.exit(
              service.upsertHook({
                harness: "antigravity",
                mode: "create",
                groupName: "my-hooks",
                event: "PreToolUse",
                matcher: "edit_file",
                command: "node guard.mjs",
                args: ["--strict"],
              }),
            );
            expect(Exit.isFailure(badArgs)).toBe(true);

            // Create SessionStart user hook -> serialized as direct command with no args key
            const afterCreate = yield* service.upsertHook({
              harness: "antigravity",
              mode: "create",
              groupName: "my-hooks",
              event: "SessionStart",
              command: "node boot.mjs",
              timeout: 15,
            });
            expect(afterCreate.hooks.some((h) => h.groupName === "my-hooks")).toBe(true);

            const rawSaved = decodeUnknownJson(yield* fs.readFileString(hooksPath)) as Record<
              string,
              Record<string, Array<Record<string, unknown>>>
            >;
            const savedEntry = rawSaved["my-hooks"]?.SessionStart?.[0];
            expect(savedEntry).toEqual({
              type: "command",
              command: "node boot.mjs",
              timeout: 15,
            });
            expect(savedEntry && "args" in savedEntry).toBe(false);
            expect(savedEntry && "hooks" in savedEntry).toBe(false);
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "preserves unrelated Claude settings.json keys (env, plugins) without leaking secrets and omits empty args",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-claude-" });
          const fakeHome = path.join(tempDir, "home");
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const settingsPath = path.join(claudeDir, "settings.json");

          // Lenient JSONC with trailing comma and secrets in env
          yield* fs.writeFileString(
            settingsPath,
            `{
  "env": { "SECRET_API_KEY": "super-secret-value" },
  "enabledPlugins": { "gardening@pster-plugins": true },
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node", "args": ["stop-gate.mjs"], "async": true, }
        ]
      }
    ]
  },
}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;
            const snap = yield* service.getSnapshot();

            expect(snap.claude.exists).toBe(true);
            expect(snap.claude.parseError).toBeNull();
            expect(JSON.stringify(snap)).not.toContain("super-secret-value");
            expect(snap.hooks).toHaveLength(1);
            expect(snap.hooks[0]?.args).toEqual(["stop-gate.mjs"]);

            // Add a user hook with empty args -> args omitted on write, env preserved
            const updated = yield* service.upsertHook({
              harness: "claude",
              mode: "create",
              event: "PreToolUse",
              matcher: "Write|Edit",
              command: "node check.mjs",
              args: [],
              timeout: 10,
              expectedRevision: snap.claude.revision,
            });
            expect(updated.hooks).toHaveLength(2);

            const savedRaw = decodeUnknownJson(yield* fs.readFileString(settingsPath)) as Record<
              string,
              unknown
            >;
            expect((savedRaw.env as Record<string, string>).SECRET_API_KEY).toBe(
              "super-secret-value",
            );
            expect(savedRaw.enabledPlugins).toEqual({ "gardening@pster-plugins": true });

            const hooksObj = savedRaw.hooks as Record<
              string,
              Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
            >;
            const newHookObj = hooksObj.PreToolUse?.[0]?.hooks?.[0];
            expect(newHookObj).toEqual({
              type: "command",
              command: "node check.mjs",
              timeout: 10,
            });
            expect(newHookObj && "args" in newHookObj).toBe(false);

            // Stale revision rejected with conflict
            const stale = yield* Effect.exit(
              service.upsertHook({
                harness: "claude",
                mode: "create",
                event: "Stop",
                command: "echo hi",
                expectedRevision: snap.claude.revision,
              }),
            );
            expect(Exit.isFailure(stale)).toBe(true);
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "protects system hooks unless confirmSystem=true, toggles via hooks.disabled.json, and keeps empty hooks.json as {}",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-toggle-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");
          const disabledPath = path.join(agyConfigDir, "hooks.disabled.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "orca-status": {
                  Stop: [{ type: "command", command: "orca.sh", customMeta: "keep-me" }],
                },
                gardening: {
                  Stop: [{ type: "command", command: "node verify.mjs", timeout: 30 }],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // System hook disable rejected without confirmSystem
            const denied = yield* Effect.exit(
              service.toggleAntigravityGroup({ groupName: "orca-status", enabled: false }),
            );
            expect(Exit.isFailure(denied)).toBe(true);

            // User hook disable succeeds and moves to hooks.disabled.json
            const afterDisable = yield* service.toggleAntigravityGroup({
              groupName: "gardening",
              enabled: false,
            });
            const gardeningGroup = afterDisable.antigravityGroups.find(
              (g) => g.name === "gardening",
            );
            expect(gardeningGroup?.enabled).toBe(false);
            expect(yield* fs.exists(disabledPath)).toBe(true);

            // Re-enable moves it back cleanly
            const afterEnable = yield* service.toggleAntigravityGroup({
              groupName: "gardening",
              enabled: true,
            });
            expect(afterEnable.antigravityGroups.find((g) => g.name === "gardening")?.enabled).toBe(
              true,
            );

            // System hook disable with confirmSystem=true succeeds and preserves unknown keys
            yield* service.toggleAntigravityGroup({
              groupName: "orca-status",
              enabled: false,
              confirmSystem: true,
            });
            const disabledRaw = decodeUnknownJson(yield* fs.readFileString(disabledPath)) as Record<
              string,
              Record<string, Array<Record<string, unknown>>>
            >;
            expect(disabledRaw["orca-status"]?.Stop?.[0]?.customMeta).toBe("keep-me");

            // Deleting last active group leaves hooks.json on disk as {}
            yield* service.deleteHook({
              harness: "antigravity",
              groupName: "gardening",
              deleteWholeGroup: true,
            });
            expect(yield* fs.exists(hooksPath)).toBe(true);
            expect((yield* fs.readFileString(hooksPath)).trim()).toBe("{}");
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "supports workflow CRUD, extracts docstring descriptions, and blocks path traversal and escaping symlinks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-wf-" });
          const fakeHome = path.join(tempDir, "home");
          const wfDir = path.join(fakeHome, ".agents", "workflows");
          yield* fs.makeDirectory(wfDir, { recursive: true });

          const outsideFile = path.join(tempDir, "secret.py");
          yield* fs.writeFileString(outsideFile, "# secret outside workflows\n");
          yield* fs.symlink(outsideFile, path.join(wfDir, "escape.py"));

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // Escaping symlink is excluded from list and rejected on read
            const initial = yield* service.getSnapshot();
            expect(initial.workflows).toHaveLength(0);

            const readEscape = yield* Effect.exit(service.readWorkflow({ name: "escape.py" }));
            expect(Exit.isFailure(readEscape)).toBe(true);

            // Invalid filenames rejected
            for (const bad of ["../evil.py", "sub/a.py", ".hidden.py", "script.sh"]) {
              const res = yield* Effect.exit(
                service.saveWorkflow({ name: bad, content: "# nope\n" }),
              );
              expect(Exit.isFailure(res)).toBe(true);
            }

            // Save, list, read, delete valid workflow
            const saved = yield* service.saveWorkflow({
              name: "review-3x.py",
              content: '"""3-round fresh-context review workflow."""\nprint("ok")\n',
            });
            expect(saved.workflows).toHaveLength(1);
            expect(saved.workflows[0]?.name).toBe("review-3x.py");
            expect(saved.workflows[0]?.description).toBe("3-round fresh-context review workflow.");

            const doc = yield* service.readWorkflow({ name: "review-3x.py" });
            expect(doc.content).toContain('print("ok")');

            const afterDelete = yield* service.deleteWorkflow({ name: "review-3x.py" });
            expect(afterDelete.workflows).toHaveLength(0);

            // Dangling symlink pointing outside workflowsDir is rejected on saveWorkflow
            const outsideNewFile = path.join(tempDir, "nested-escape", "pwned.py");
            yield* fs.symlink(outsideNewFile, path.join(wfDir, "dangling.py"));
            const saveDangling = yield* Effect.exit(
              service.saveWorkflow({ name: "dangling.py", content: "# should not escape\n" }),
            );
            expect(Exit.isFailure(saveDangling)).toBe(true);
            if (Exit.isFailure(saveDangling)) {
              const err = Option.getOrNull(Cause.findErrorOption(saveDangling.cause));
              expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
            }
            expect(yield* fs.exists(outsideNewFile)).toBe(false);

            // Directory with a .py name is rejected on readWorkflow
            yield* fs.makeDirectory(path.join(wfDir, "dir.py"));
            const readDir = yield* Effect.exit(service.readWorkflow({ name: "dir.py" }));
            expect(Exit.isFailure(readDir)).toBe(true);
            if (Exit.isFailure(readDir)) {
              const err = Option.getOrNull(Cause.findErrorOption(readDir.cause));
              expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
            }
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("classifies and protects Claude system hooks when the system marker is in args", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-claude-args-" });
        const fakeHome = path.join(tempDir, "home");
        const claudeDir = path.join(fakeHome, ".claude");
        yield* fs.makeDirectory(claudeDir, { recursive: true });
        const settingsPath = path.join(claudeDir, "settings.json");

        yield* fs.writeFileString(
          settingsPath,
          `${JSON.stringify(
            {
              hooks: {
                PreToolUse: [
                  {
                    matcher: "Edit|Write",
                    hooks: [
                      {
                        type: "command",
                        command: "node",
                        args: ["/home/user/.orca/agent-hooks/orca-file-protection.mjs"],
                      },
                    ],
                  },
                ],
              },
            },
            null,
            2,
          )}\n`,
        );

        yield* Effect.gen(function* () {
          const service = yield* HooksWorkflowsService.HooksWorkflowsService;
          const snap = yield* service.getSnapshot();
          expect(snap.hooks).toHaveLength(1);
          expect(snap.hooks[0]?.origin).toBe("system");
          expect(snap.hooks[0]?.systemSource).toBe("orca");

          // Update without confirmSystem is blocked
          const deniedUpdate = yield* Effect.exit(
            service.upsertHook({
              harness: "claude",
              mode: "update",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
              command: "echo",
              args: ["replaced"],
            }),
          );
          expect(Exit.isFailure(deniedUpdate)).toBe(true);
          if (Exit.isFailure(deniedUpdate)) {
            const err = Option.getOrNull(Cause.findErrorOption(deniedUpdate.cause));
            expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
          }

          // Delete without confirmSystem is blocked
          const deniedDelete = yield* Effect.exit(
            service.deleteHook({
              harness: "claude",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
            }),
          );
          expect(Exit.isFailure(deniedDelete)).toBe(true);
          if (Exit.isFailure(deniedDelete)) {
            const err = Option.getOrNull(Cause.findErrorOption(deniedDelete.cause));
            expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
          }

          // Create with system marker in args without confirmSystem is blocked
          const deniedCreate = yield* Effect.exit(
            service.upsertHook({
              harness: "claude",
              mode: "create",
              event: "Stop",
              command: "npx",
              args: ["ai-memory", "hook"],
            }),
          );
          expect(Exit.isFailure(deniedCreate)).toBe(true);
          if (Exit.isFailure(deniedCreate)) {
            const err = Option.getOrNull(Cause.findErrorOption(deniedCreate.cause));
            expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
          }
        }).pipe(Effect.provide(makeTestLayer(fakeHome)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect(
    "rejects non-integer Antigravity subHookIndex and re-enables groups with inline enabled: false",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-agy-edge-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");
          const disabledPath = path.join(agyConfigDir, "hooks.disabled.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "my-hooks": {
                  PreToolUse: [
                    {
                      matcher: "*",
                      hooks: [{ type: "command", command: "node a.mjs" }],
                    },
                  ],
                },
                "inline-disabled": {
                  enabled: false,
                  Stop: [{ type: "command", command: "node b.mjs" }],
                },
                "orca-inline-disabled": {
                  enabled: false,
                  Stop: [{ type: "command", command: "node orca.mjs" }],
                },
              },
              null,
              2,
            )}\n`,
          );
          yield* fs.writeFileString(
            disabledPath,
            `${JSON.stringify(
              {
                "disabled-with-inline": {
                  enabled: false,
                  Stop: [{ type: "command", command: "node c.mjs" }],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // Fractional and NaN subHookIndex are rejected without deleting the hook
            for (const badSubIndex of [0.5, Number.NaN]) {
              const badDelete = yield* Effect.exit(
                service.deleteHook({
                  harness: "antigravity",
                  groupName: "my-hooks",
                  event: "PreToolUse",
                  entryIndex: 0,
                  subHookIndex: badSubIndex,
                }),
              );
              expect(Exit.isFailure(badDelete)).toBe(true);
              if (Exit.isFailure(badDelete)) {
                const err = Option.getOrNull(Cause.findErrorOption(badDelete.cause));
                expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
              }

              const badUpdate = yield* Effect.exit(
                service.upsertHook({
                  harness: "antigravity",
                  mode: "update",
                  groupName: "my-hooks",
                  event: "PreToolUse",
                  entryIndex: 0,
                  subHookIndex: badSubIndex,
                  command: "node changed.mjs",
                }),
              );
              expect(Exit.isFailure(badUpdate)).toBe(true);
              if (Exit.isFailure(badUpdate)) {
                const err = Option.getOrNull(Cause.findErrorOption(badUpdate.cause));
                expect(isHooksWorkflowsError(err) && err.code).toBe("invalid_request");
              }
            }
            const stillThere = yield* service.getSnapshot();
            expect(stillThere.hooks.some((h) => h.groupName === "my-hooks")).toBe(true);

            // Re-enabling inline-disabled user group clears inline enabled: false
            const afterInlineEnable = yield* service.toggleAntigravityGroup({
              groupName: "inline-disabled",
              enabled: true,
            });
            expect(
              afterInlineEnable.antigravityGroups.find((g) => g.name === "inline-disabled")
                ?.enabled,
            ).toBe(true);

            // Re-enabling inline-disabled system group enforces confirmSystem
            const deniedSysEnable = yield* Effect.exit(
              service.toggleAntigravityGroup({
                groupName: "orca-inline-disabled",
                enabled: true,
              }),
            );
            expect(Exit.isFailure(deniedSysEnable)).toBe(true);
            if (Exit.isFailure(deniedSysEnable)) {
              const err = Option.getOrNull(Cause.findErrorOption(deniedSysEnable.cause));
              expect(isHooksWorkflowsError(err) && err.code).toBe("system_hook_protected");
            }
            const allowedSysEnable = yield* service.toggleAntigravityGroup({
              groupName: "orca-inline-disabled",
              enabled: true,
              confirmSystem: true,
            });
            expect(
              allowedSysEnable.antigravityGroups.find((g) => g.name === "orca-inline-disabled")
                ?.enabled,
            ).toBe(true);

            // Restoring from hooks.disabled.json also strips inline enabled: false
            const afterRestore = yield* service.toggleAntigravityGroup({
              groupName: "disabled-with-inline",
              enabled: true,
            });
            expect(
              afterRestore.antigravityGroups.find((g) => g.name === "disabled-with-inline")
                ?.enabled,
            ).toBe(true);
            const activeRaw = decodeUnknownJson(yield* fs.readFileString(hooksPath)) as Record<
              string,
              Record<string, unknown>
            >;
            expect("enabled" in (activeRaw["disabled-with-inline"] ?? {})).toBe(false);
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "preserves omitted optional fields on partial update and clears them when explicitly set to null/empty",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-partial-" });
          const fakeHome = path.join(tempDir, "home");
          const agyConfigDir = path.join(fakeHome, ".gemini", "config");
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(agyConfigDir, { recursive: true });
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const hooksPath = path.join(agyConfigDir, "hooks.json");
          const settingsPath = path.join(claudeDir, "settings.json");

          yield* fs.writeFileString(
            hooksPath,
            `${JSON.stringify(
              {
                "my-hooks": {
                  SessionStart: [{ type: "command", command: "node boot.mjs", timeout: 25 }],
                },
              },
              null,
              2,
            )}\n`,
          );
          yield* fs.writeFileString(
            settingsPath,
            `${JSON.stringify(
              {
                hooks: {
                  PreToolUse: [
                    {
                      matcher: "Edit",
                      hooks: [
                        {
                          type: "command",
                          command: "node",
                          args: ["script.mjs", "--flag"],
                          timeout: 15,
                          onFailure: "ignore",
                          if: "tool == 'Edit'",
                        },
                      ],
                    },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;

            // Partial Antigravity update omitting timeout preserves existing timeout
            yield* service.upsertHook({
              harness: "antigravity",
              mode: "update",
              groupName: "my-hooks",
              event: "SessionStart",
              entryIndex: 0,
              command: "node boot-v2.mjs",
            });
            const agyAfterPartial = decodeUnknownJson(
              yield* fs.readFileString(hooksPath),
            ) as Record<string, Record<string, Array<Record<string, unknown>>>>;
            expect(agyAfterPartial["my-hooks"]?.SessionStart?.[0]).toEqual({
              type: "command",
              command: "node boot-v2.mjs",
              timeout: 25,
            });

            // Explicit null clears Antigravity timeout
            yield* service.upsertHook({
              harness: "antigravity",
              mode: "update",
              groupName: "my-hooks",
              event: "SessionStart",
              entryIndex: 0,
              command: "node boot-v2.mjs",
              timeout: null,
            });
            const agyAfterClear = decodeUnknownJson(yield* fs.readFileString(hooksPath)) as Record<
              string,
              Record<string, Array<Record<string, unknown>>>
            >;
            expect(agyAfterClear["my-hooks"]?.SessionStart?.[0]).toEqual({
              type: "command",
              command: "node boot-v2.mjs",
            });

            // Partial Claude update omitting args, onFailure, conditionIf preserves them
            yield* service.upsertHook({
              harness: "claude",
              mode: "update",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
              command: "node",
              timeout: 30,
            });
            const claudeAfterPartial = decodeUnknownJson(
              yield* fs.readFileString(settingsPath),
            ) as {
              hooks: Record<
                string,
                Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
              >;
            };
            expect(claudeAfterPartial.hooks.PreToolUse?.[0]?.hooks?.[0]).toEqual({
              type: "command",
              command: "node",
              args: ["script.mjs", "--flag"],
              timeout: 30,
              onFailure: "ignore",
              if: "tool == 'Edit'",
            });

            // Explicit [] / null / "" clears Claude optional fields
            yield* service.upsertHook({
              harness: "claude",
              mode: "update",
              event: "PreToolUse",
              entryIndex: 0,
              subHookIndex: 0,
              command: "node check.mjs",
              args: [],
              timeout: null,
              onFailure: "",
              conditionIf: null,
            });
            const claudeAfterClear = decodeUnknownJson(yield* fs.readFileString(settingsPath)) as {
              hooks: Record<
                string,
                Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
              >;
            };
            expect(claudeAfterClear.hooks.PreToolUse?.[0]?.hooks?.[0]).toEqual({
              type: "command",
              command: "node check.mjs",
            });
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "classifies Windows backslash paths as system hooks and enforces confirmSystem protection",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          expect(
            HooksWorkflowsService.classifyClaudeOrigin("node", [
              "C:\\Users\\alice\\.orca\\agent-hooks\\status.mjs",
            ]),
          ).toEqual({ origin: "system", systemSource: "orca" });

          expect(
            HooksWorkflowsService.classifyClaudeOrigin(
              "C:\\Users\\alice\\.harpia\\hooks\\guard.mjs",
            ),
          ).toEqual({ origin: "system", systemSource: "harpia" });

          expect(
            HooksWorkflowsService.classifyAntigravityOrigin("custom-group", [
              "node C:\\Users\\alice\\.orca\\agent-hooks\\status.mjs",
            ]),
          ).toEqual({ origin: "system", systemSource: "orca" });

          expect(
            HooksWorkflowsService.classifyAntigravityOrigin("custom-group", [
              "C:\\Users\\alice\\.harpia\\scripts\\check.exe",
            ]),
          ).toEqual({ origin: "system", systemSource: "harpia" });

          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-win-" });
          const fakeHome = path.join(tempDir, "home");
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const settingsPath = path.join(claudeDir, "settings.json");

          yield* fs.writeFileString(
            settingsPath,
            `${JSON.stringify(
              {
                hooks: {
                  Stop: [
                    {
                      hooks: [
                        {
                          type: "command",
                          command: "node",
                          args: ["C:\\Users\\alice\\.orca\\agent-hooks\\status.mjs"],
                        },
                      ],
                    },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          yield* Effect.gen(function* () {
            const service = yield* HooksWorkflowsService.HooksWorkflowsService;
            const snap = yield* service.getSnapshot();
            expect(snap.hooks).toHaveLength(1);
            expect(snap.hooks[0]?.origin).toBe("system");
            expect(snap.hooks[0]?.systemSource).toBe("orca");

            const blockedDelete = yield* Effect.exit(
              service.deleteHook({
                harness: "claude",
                event: "Stop",
                entryIndex: 0,
                subHookIndex: 0,
                confirmSystem: false,
              }),
            );
            expect(Exit.isFailure(blockedDelete)).toBe(true);
            if (Exit.isFailure(blockedDelete)) {
              const failure = Cause.findErrorOption(blockedDelete.cause);
              expect(Option.isSome(failure)).toBe(true);
              if (Option.isSome(failure) && isHooksWorkflowsError(failure.value)) {
                expect(failure.value.code).toBe("system_hook_protected");
              }
            }
          }).pipe(Effect.provide(makeTestLayer(fakeHome)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
