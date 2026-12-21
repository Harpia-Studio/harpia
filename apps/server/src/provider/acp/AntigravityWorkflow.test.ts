// oxlint-disable effecttsgo/node-builtin-import -- creates temporary script and log fixtures on disk for workflow file tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AGENT_ARTIFACT_OUTPUT_KEY } from "@harpia/shared/agentArtifact";
import { compactDynamicToolOutput } from "@harpia/shared/toolOutput";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";

import { makeAntigravityArtifactEnricher } from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import {
  antigravityCommandOutlivesPrompt,
  antigravityToolOutlivesPrompt,
  makeAntigravityUpdateStepsPlans,
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
} from "./AntigravityProtocol.ts";
import {
  buildAntigravityWorkflowSnapshot,
  detectWorkflowLogTerminalState,
  discoverAntigravityWorkflowLogPath,
  extractAntigravityWorkflowContentText,
  extractAntigravityWorkflowRawOutputText,
  extractAntigravityWorkflowStepIndex,
  extractDeclaredWorkflowPhases,
  extractDeclaredWorkflowPhasesFromScript,
  isAntigravityBackgroundWorkflowText,
  isAntigravityWorkflowToolCall,
  parseAntigravityWorkflowLogContent,
  readAntigravityWorkflowLogTail,
  resolveAntigravityWorkflowLogPath,
  startAntigravityWorkflowLogWatcher,
  type AntigravityWorkflowSnapshot,
} from "./AntigravityWorkflow.ts";

describe("AntigravityWorkflow", () => {
  it("extracts declared phases from Python workflow scripts", () => {
    const script = `
# phase("Commented Out")
my_phase("Not A Phase")
phase(
    name="Phase 1: Init"
)
phase(title=f'Phase 2: Parallel')
phase(label=r"Phase 3: \\"Quoted\\"")
phase(f"Dynamic {i}")
phase("Phase 1: Init")
`;
    expect(extractDeclaredWorkflowPhasesFromScript(script)).toEqual([
      "Phase 1: Init",
      "Phase 2: Parallel",
      'Phase 3: "Quoted"',
    ]);
  });

  it.effect("extracts phases from ScriptPath inside cwd/dataDir and rejects traversal", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-wf-script-")),
      );
      const cwd = NodePath.join(root, "workspace");
      const dataDir = NodePath.join(root, "data");
      const outside = NodePath.join(root, "outside");

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* Effect.promise(() => NodeFSP.mkdir(cwd, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(dataDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(outside, { recursive: true }));

          const validScript = NodePath.join(cwd, "plan.py");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(validScript, 'phase("Discover")\nphase("Verify")\n', "utf8"),
          );

          const convBrainDir = NodePath.join(dataDir, "brain", "conv-1");
          const otherBrainDir = NodePath.join(dataDir, "brain", "conv-2");
          yield* Effect.promise(() => NodeFSP.mkdir(convBrainDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(otherBrainDir, { recursive: true }));

          const brainScript = NodePath.join(convBrainDir, "shared.py");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(brainScript, 'phase("FromBrainDir")\n', "utf8"),
          );

          const otherBrainScript = NodePath.join(otherBrainDir, "other.py");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(otherBrainScript, 'phase("OtherSession")\n', "utf8"),
          );

          const topLevelDataSecret = NodePath.join(dataDir, "antigravity-oauth-token");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(topLevelDataSecret, 'phase("OAuthLeaked")\n', "utf8"),
          );

          const outsideScript = NodePath.join(outside, "secret.py");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(outsideScript, 'phase("Leaked")\n', "utf8"),
          );

          const symlinkEscape = NodePath.join(cwd, "escape.py");
          yield* Effect.promise(() => NodeFSP.symlink(outsideScript, symlinkEscape));

          expect(
            yield* extractDeclaredWorkflowPhases({ ScriptPath: "plan.py" }, cwd, dataDir, "conv-1"),
          ).toEqual(["Discover", "Verify"]);

          expect(
            yield* extractDeclaredWorkflowPhases(
              { ScriptPath: brainScript },
              cwd,
              dataDir,
              "conv-1",
            ),
          ).toEqual(["FromBrainDir"]);

          // Top-level dataDir files (OAuth tokens) and other sessions' brain scripts must be rejected.
          expect(
            yield* extractDeclaredWorkflowPhases(
              { ScriptPath: topLevelDataSecret },
              cwd,
              dataDir,
              "conv-1",
            ),
          ).toEqual([]);
          expect(
            yield* extractDeclaredWorkflowPhases({ ScriptPath: topLevelDataSecret }, cwd, dataDir),
          ).toEqual([]);
          expect(
            yield* extractDeclaredWorkflowPhases(
              { ScriptPath: otherBrainScript },
              cwd,
              dataDir,
              "conv-1",
            ),
          ).toEqual([]);

          // Traversal and symlink escapes must return empty.
          expect(
            yield* extractDeclaredWorkflowPhases(
              { ScriptPath: "../outside/secret.py" },
              cwd,
              dataDir,
              "conv-1",
            ),
          ).toEqual([]);
          expect(
            yield* extractDeclaredWorkflowPhases(
              { ScriptPath: outsideScript },
              cwd,
              dataDir,
              "conv-1",
            ),
          ).toEqual([]);
          expect(
            yield* extractDeclaredWorkflowPhases(
              { ScriptPath: "escape.py" },
              cwd,
              dataDir,
              "conv-1",
            ),
          ).toEqual([]);
        }),
        Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
      );
    }),
  );

  it("resolves workflow log paths strictly inside the session tasks dir and rejects token/cross-session paths", () => {
    expect(
      resolveAntigravityWorkflowLogPath(
        {
          text: "Log: file:///tmp/agy/brain/conv-1/.system_generated/tasks/task-4.log",
        },
        "/tmp/agy",
        "conv-1",
      ),
    ).toBe("/tmp/agy/brain/conv-1/.system_generated/tasks/task-4.log");

    expect(
      resolveAntigravityWorkflowLogPath(
        "Log: file:///tmp/agy/brain/conv-1/.system_generated/tasks/task-4.log).",
        "/tmp/agy",
        "conv-1",
      ),
    ).toBe("/tmp/agy/brain/conv-1/.system_generated/tasks/task-4.log");

    expect(resolveAntigravityWorkflowLogPath(undefined, "/data/agy", "conv-123", 12)).toBe(
      NodePath.join("/data/agy", "brain", "conv-123", ".system_generated", "tasks", "task-12.log"),
    );

    // Top-level dataDir files (OAuth tokens, acp_token.json, loose logs), cross-session brain logs,
    // nested paths, non-.log files, missing conversationId, and traversal must all be rejected.
    expect(
      resolveAntigravityWorkflowLogPath(
        "Task logs are available at: file:///tmp/agy/antigravity-oauth-token",
        "/tmp/agy",
        "conv-1",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath(
        "Log: file:///tmp/agy/acp_token.json",
        "/tmp/agy",
        "conv-1",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath(
        "Workflow running.\nTask logs are available at: file:///tmp/agy/task-7.log\n",
        "/tmp/agy",
        "conv-1",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath(
        "Log: file:///tmp/agy/brain/conv-2/.system_generated/tasks/task-4.log",
        "/tmp/agy",
        "conv-1",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath(
        "Log: file:///tmp/agy/brain/conv-1/.system_generated/tasks/nested/task-4.log",
        "/tmp/agy",
        "conv-1",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath(
        "Log: file:///tmp/agy/brain/conv-1/.system_generated/tasks/task-4.json",
        "/tmp/agy",
        "conv-1",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath(
        "Log: file:///tmp/agy/brain/conv-1/.system_generated/tasks/task-4.log",
        "/tmp/agy",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath(
        "Task logs are available at: file:///tmp/agy/brain/conv-1/.system_generated/tasks/task-7.log",
        undefined,
        "conv-1",
      ),
    ).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath("Log: file:///etc/passwd", "/tmp/agy", "conv-1"),
    ).toBeUndefined();
    expect(resolveAntigravityWorkflowLogPath(undefined, "/data/agy", "../etc", 3)).toBeUndefined();
    expect(resolveAntigravityWorkflowLogPath(undefined, "/data/agy", "a/b", 3)).toBeUndefined();
    expect(resolveAntigravityWorkflowLogPath(undefined, "/data/agy", "", 3)).toBeUndefined();
    expect(
      resolveAntigravityWorkflowLogPath("Log: file:///tmp/agy/../etc/passwd", "/tmp/agy", "conv-1"),
    ).toBeUndefined();
  });

  it.effect(
    "refuses to read or watch workflow logs outside the session tasks dir, OAuth tokens, or via symlink escape",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-wf-confine-")),
        );
        const dataDir = NodePath.join(root, "data");
        const convId = "conv-safe";
        const tasksDir = NodePath.join(dataDir, "brain", convId, ".system_generated", "tasks");
        const otherTasksDir = NodePath.join(
          dataDir,
          "brain",
          "conv-other",
          ".system_generated",
          "tasks",
        );
        const outsideDir = NodePath.join(root, "outside");

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(() => NodeFSP.mkdir(tasksDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(otherTasksDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));

            const validLog = NodePath.join(tasksDir, "task-1.log");
            yield* Effect.promise(() => NodeFSP.writeFile(validLog, "- [phase] Safe\n", "utf8"));

            const otherSessionLog = NodePath.join(otherTasksDir, "task-1.log");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(otherSessionLog, "- [phase] Other\n", "utf8"),
            );

            const oauthToken = NodePath.join(dataDir, "antigravity-oauth-token");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(oauthToken, "secret-oauth-token", "utf8"),
            );

            const acpToken = NodePath.join(dataDir, "acp_token.json");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(acpToken, '{"access_token":"secret"}', "utf8"),
            );

            const outsideSecret = NodePath.join(outsideDir, "secret.log");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(outsideSecret, "- [phase] Secret\n", "utf8"),
            );

            const symlinkEscape = NodePath.join(tasksDir, "escape.log");
            yield* Effect.promise(() => NodeFSP.symlink(outsideSecret, symlinkEscape));

            expect(yield* readAntigravityWorkflowLogTail(validLog, dataDir, convId)).toBe(
              "- [phase] Safe\n",
            );
            expect(yield* readAntigravityWorkflowLogTail(validLog, dataDir)).toBeUndefined();
            expect(
              yield* readAntigravityWorkflowLogTail(validLog, undefined, convId),
            ).toBeUndefined();
            expect(
              yield* readAntigravityWorkflowLogTail(oauthToken, dataDir, convId),
            ).toBeUndefined();
            expect(
              yield* readAntigravityWorkflowLogTail(acpToken, dataDir, convId),
            ).toBeUndefined();
            expect(
              yield* readAntigravityWorkflowLogTail(otherSessionLog, dataDir, convId),
            ).toBeUndefined();
            expect(
              yield* readAntigravityWorkflowLogTail("/etc/passwd", dataDir, convId),
            ).toBeUndefined();
            expect(
              yield* readAntigravityWorkflowLogTail(outsideSecret, dataDir, convId),
            ).toBeUndefined();
            expect(
              yield* readAntigravityWorkflowLogTail(symlinkEscape, dataDir, convId),
            ).toBeUndefined();

            const scope = yield* Scope.make();
            const escapedSnapshots: Array<AntigravityWorkflowSnapshot> = [];

            yield* startAntigravityWorkflowLogWatcher({
              scope,
              logPath: symlinkEscape,
              dataDir,
              conversationId: convId,
              callId: "agy-step-escape",
              getDescription: () => "Escape",
              getDeclaredPhases: () => [],
              activePollMs: 50,
              idlePollMs: 50,
              maxWatchMs: 200,
              onSnapshot: (snapshot) =>
                Effect.sync(() => {
                  escapedSnapshots.push(snapshot);
                }),
            });
            yield* startAntigravityWorkflowLogWatcher({
              scope,
              logPath: oauthToken,
              dataDir,
              conversationId: convId,
              callId: "agy-step-oauth",
              getDescription: () => "OAuth",
              getDeclaredPhases: () => [],
              activePollMs: 50,
              idlePollMs: 50,
              maxWatchMs: 200,
              onSnapshot: (snapshot) =>
                Effect.sync(() => {
                  escapedSnapshots.push(snapshot);
                }),
            });

            yield* TestClock.adjust("150 millis");
            yield* Scope.close(scope, Exit.void);
            expect(escapedSnapshots).toEqual([]);
          }),
          Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
        );
      }),
  );

  it("detects terminal states and parses phases, agents, logs, and output", () => {
    const midLog = [
      "- [phase] Investigate",
      "- starting 2 investigators",
      '- [agent:self] Worker A: done (uuid-1): "ok"',
      "- [agent:self] Worker B: running",
    ].join("\n");

    expect(detectWorkflowLogTerminalState(midLog)).toEqual({
      isCompleted: false,
      isFailed: false,
    });

    const parsedMid = parseAntigravityWorkflowLogContent(midLog, "running", [
      "Investigate",
      "Synthesize",
    ]);
    expect(parsedMid.currentPhase).toBe("Investigate");
    expect(parsedMid.phases).toHaveLength(2);
    expect(parsedMid.phases[0]?.status).toBe("running");
    expect(parsedMid.phases[1]).toMatchObject({ name: "Synthesize", status: "pending" });
    expect(parsedMid.agents).toHaveLength(2);
    expect(parsedMid.agents[0]).toMatchObject({
      id: "uuid-1",
      role: "Worker A",
      agentType: "self",
      state: "done",
      conversationId: "uuid-1",
      result: '"ok"',
      phase: "Investigate",
    });
    expect(parsedMid.agents[1]?.state).toBe("working");

    const doneLog = [
      'Workflow "Unified Plan" completed.',
      "Logs:",
      "- [phase] Investigate",
      '- [agent:self] Worker A: done (uuid-1): "A"',
      "- [phase] Synthesize",
      "- all set",
      "Output:",
      "Final summary line.",
    ].join("\n");

    expect(detectWorkflowLogTerminalState(doneLog)).toEqual({
      isCompleted: true,
      isFailed: false,
    });
    const parsedDone = parseAntigravityWorkflowLogContent(doneLog, "completed");
    expect(parsedDone.phases.map((phase) => phase.status)).toEqual(["done", "done"]);
    expect(parsedDone.output).toBe("Final summary line.");

    const failedLog = [
      "- [phase] Audit",
      "- [agent:research] Deep Audit: failed (cid-9): timeout exceeded",
      "Traceback (most recent call last):",
      '  File "wf.py", line 4',
      "WorkflowError: agent failed",
    ].join("\n");

    expect(detectWorkflowLogTerminalState(failedLog)).toEqual({
      isCompleted: false,
      isFailed: true,
    });
    const parsedFailed = parseAntigravityWorkflowLogContent(failedLog, "failed");
    expect(parsedFailed.phases[0]?.status).toBe("failed");
    expect(parsedFailed.agents[0]).toMatchObject({
      state: "failed",
      result: "timeout exceeded",
    });

    // Completed workflow whose Output: contains a Python traceback stays completed.
    const completedWithTracebackInOutput = [
      'Workflow "Analyze Crash" completed.',
      "Logs:",
      "- [phase] Inspect",
      "Output:",
      "Traceback (most recent call last):",
      '  File "app.py", line 10',
      "WorkflowError: reproduced inside test output",
    ].join("\n");
    expect(detectWorkflowLogTerminalState(completedWithTracebackInOutput)).toEqual({
      isCompleted: true,
      isFailed: false,
    });

    // Agent initially logged without conversationId is updated in place when conversationId arrives.
    const agentUpgradeLog = [
      "- [phase] Investigate",
      "- [agent:self] Worker B: running",
      '- [agent:self] Worker B: done (cid-b): "finished"',
    ].join("\n");
    const parsedUpgrade = parseAntigravityWorkflowLogContent(agentUpgradeLog, "running");
    expect(parsedUpgrade.agents).toHaveLength(1);
    expect(parsedUpgrade.agents[0]).toMatchObject({
      id: "cid-b",
      role: "Worker B",
      state: "done",
      conversationId: "cid-b",
      result: '"finished"',
    });
    expect(parsedUpgrade.phases[0]?.agents).toEqual(parsedUpgrade.agents);
  });

  it.effect("tails live workflow log updates and stops automatically on terminal state", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-wf-watch-")),
      );
      const tasksDir = NodePath.join(dir, "brain", "conv-7", ".system_generated", "tasks");
      const logPath = NodePath.join(tasksDir, "task-7.log");

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* Effect.promise(() => NodeFSP.mkdir(tasksDir, { recursive: true }));
          const snapshots: Array<AntigravityWorkflowSnapshot> = [];
          const firstSnapshot = yield* Deferred.make<void>();
          const doneSnapshot = yield* Deferred.make<void>();
          const scope = yield* Scope.make();

          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              logPath,
              "- [phase] Discover\n- [agent:self] Scanner: running\n",
              "utf8",
            ),
          );

          let liveDescription = "Workflow";
          let liveDeclaredPhases: Array<string> = ["Discover"];

          yield* startAntigravityWorkflowLogWatcher({
            scope,
            logPath,
            dataDir: dir,
            callId: "agy-step-7",
            conversationId: "conv-7",
            stepIndex: 7,
            getDescription: () => liveDescription,
            getDeclaredPhases: () => liveDeclaredPhases,
            startedAt: "2026-01-01T00:00:00.000Z",
            activePollMs: 200,
            idlePollMs: 500,
            maxWatchMs: 5_000,
            onSnapshot: (snapshot) =>
              Effect.sync(() => {
                snapshots.push(snapshot);
              }).pipe(
                Effect.andThen(Deferred.succeed(firstSnapshot, undefined).pipe(Effect.asVoid)),
                Effect.andThen(
                  snapshot.state === "completed" || snapshot.state === "failed"
                    ? Deferred.succeed(doneSnapshot, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
          });

          yield* Deferred.await(firstSnapshot);
          expect(snapshots[0]).toMatchObject({
            state: "running",
            description: "Workflow",
            currentPhase: "Discover",
          });

          // Later tool_call_update frames supply Description and declared phases dynamically.
          liveDescription = "Live Test";
          liveDeclaredPhases = ["Discover", "Finish", "Report"];

          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              logPath,
              '- [phase] Finish\n- [agent:self] Scanner: done (u-1): "ok"\nOutput:\nALL_DONE\n',
              "utf8",
            ),
          );

          yield* TestClock.adjust("250 millis");
          yield* Deferred.await(doneSnapshot);
          yield* Scope.close(scope, Exit.void);

          const last = snapshots.at(-1);
          expect(last).toMatchObject({
            callId: "agy-step-7",
            conversationId: "conv-7",
            stepIndex: 7,
            description: "Live Test",
            state: "completed",
            output: "ALL_DONE",
            logPath,
          });
          expect(last?.phases.map((p) => [p.name, p.status])).toEqual([
            ["Discover", "done"],
            ["Finish", "done"],
            ["Report", "pending"],
          ]);
        }),
        Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
    }),
  );

  it.effect(
    "streams background run_workflow logs from update.content file:// URL and via task-*.log discovery",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-wf-bg-")),
        );
        const convId = "conv-bg-5";
        const tasksDir = NodePath.join(dir, "brain", convId, ".system_generated", "tasks");
        const task5Path = NodePath.join(tasksDir, "task-5.log");
        const task6Path = NodePath.join(tasksDir, "task-6.log");

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(() => NodeFSP.mkdir(tasksDir, { recursive: true }));

            const bgText = [
              `Tool is running as a background task with task id: ${convId}/task-5`,
              `Task logs are available at: file://${task5Path}`,
            ].join("\n");
            const acpContent = [{ type: "content", content: { type: "text", text: bgText } }];

            expect(extractAntigravityWorkflowContentText(acpContent)).toBe(bgText);
            expect(extractAntigravityWorkflowRawOutputText(undefined, acpContent)).toBe(bgText);
            expect(isAntigravityBackgroundWorkflowText(bgText)).toBe(true);
            expect(isAntigravityBackgroundWorkflowText(`${bgText}\nOutput:\nDone`)).toBe(false);
            expect(
              extractAntigravityWorkflowStepIndex(
                "call_2371795356537087491",
                undefined,
                undefined,
                undefined,
                acpContent,
              ),
            ).toBe(5);
            expect(
              resolveAntigravityWorkflowLogPath(undefined, dir, convId, undefined, acpContent),
            ).toBe(task5Path);

            // Case 1: Background tool call with file:// URL in update.content (call_2371795356537087491).
            const snapshots1: Array<AntigravityWorkflowSnapshot> = [];
            const phase2Running = yield* Deferred.make<void>();
            const done1 = yield* Deferred.make<void>();
            const scope1 = yield* Scope.make();
            let resolvedPath1: string | undefined;

            yield* startAntigravityWorkflowLogWatcher({
              scope: scope1,
              getLogPath: () => resolvedPath1,
              dataDir: dir,
              callId: "call_2371795356537087491",
              conversationId: convId,
              stepIndex: 5,
              getDescription: () => "Coleta e Resumo",
              getDeclaredPhases: () => ["Coleta em paralelo", "Resumo"],
              startedAt: "2026-12-15T23:00:00.000Z",
              activePollMs: 200,
              idlePollMs: 500,
              maxWatchMs: 5_000,
              onSnapshot: (snapshot) =>
                Effect.sync(() => {
                  snapshots1.push(snapshot);
                }).pipe(
                  Effect.andThen(
                    snapshot.state === "running" && snapshot.currentPhase === "Resumo"
                      ? Deferred.succeed(phase2Running, undefined).pipe(Effect.asVoid)
                      : Effect.void,
                  ),
                  Effect.andThen(
                    snapshot.state === "completed" || snapshot.state === "failed"
                      ? Deferred.succeed(done1, undefined).pipe(Effect.asVoid)
                      : Effect.void,
                  ),
                ),
            });

            // Simulate tool_call_update(status="completed") arriving with background content before log finishes.
            resolvedPath1 = resolveAntigravityWorkflowLogPath(
              undefined,
              dir,
              convId,
              undefined,
              acpContent,
            );
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                task5Path,
                [
                  "- [phase] Coleta em paralelo",
                  '- [agent:research] Coletor A: done (cid-a): "dados A"',
                  '- [agent:research] Coletor B: done (cid-b): "dados B"',
                  "- [phase] Resumo",
                  "- consolidando achados",
                  "- [agent:self] Sintetizador: working (cid-c)",
                ].join("\n") + "\n",
                "utf8",
              ),
            );

            yield* TestClock.adjust("250 millis");
            yield* Deferred.await(phase2Running);

            const mid = snapshots1.at(-1);
            expect(mid?.state).toBe("running");
            expect(mid?.currentPhase).toBe("Resumo");
            expect(mid?.phases.map((p) => [p.name, p.status])).toEqual([
              ["Coleta em paralelo", "done"],
              ["Resumo", "running"],
            ]);
            expect(mid?.agents).toHaveLength(3);

            yield* Effect.promise(() =>
              NodeFSP.appendFile(
                task5Path,
                [
                  '- [agent:self] Sintetizador: done (cid-c): "resumo pronto"',
                  "Output:",
                  "Relatorio final consolidado.",
                ].join("\n") + "\n",
                "utf8",
              ),
            );

            yield* TestClock.adjust("250 millis");
            yield* Deferred.await(done1);
            yield* Scope.close(scope1, Exit.void);

            const final1 = snapshots1.at(-1);
            expect(final1).toMatchObject({
              callId: "call_2371795356537087491",
              state: "completed",
              output: "Relatorio final consolidado.",
              logPath: task5Path,
            });
            expect(final1?.phases.map((p) => [p.name, p.status])).toEqual([
              ["Coleta em paralelo", "done"],
              ["Resumo", "done"],
            ]);
            expect(final1?.agents.map((a) => [a.role, a.state])).toEqual([
              ["Coletor A", "done"],
              ["Coletor B", "done"],
              ["Sintetizador", "done"],
            ]);
            expect(final1?.logs).toContain("consolidando achados");

            // Case 2: No file:// URL in update; watcher discovers unclaimed task-6.log via discoverAntigravityWorkflowLogPath.
            const claimed = new Set([task5Path]);
            const startedAtMs = yield* Clock.currentTimeMillis;
            const discoveredPaths: Array<string> = [];
            const snapshots2: Array<AntigravityWorkflowSnapshot> = [];
            const done2 = yield* Deferred.make<void>();
            const scope2 = yield* Scope.make();

            yield* startAntigravityWorkflowLogWatcher({
              scope: scope2,
              discoverLogPath: () =>
                discoverAntigravityWorkflowLogPath({
                  dataDir: dir,
                  conversationId: convId,
                  startedAtMs,
                  claimedPaths: claimed,
                }),
              onLogPathDiscovered: (p) => {
                discoveredPaths.push(p);
                claimed.add(p);
              },
              dataDir: dir,
              callId: "call_no_file_url",
              conversationId: convId,
              getDescription: () => "Discovered Workflow",
              getDeclaredPhases: () => ["Coleta em paralelo", "Resumo"],
              startedAt: "2026-12-15T23:00:00.000Z",
              activePollMs: 200,
              idlePollMs: 500,
              maxWatchMs: 5_000,
              onSnapshot: (snapshot) =>
                Effect.sync(() => {
                  snapshots2.push(snapshot);
                }).pipe(
                  Effect.andThen(
                    snapshot.state === "completed" || snapshot.state === "failed"
                      ? Deferred.succeed(done2, undefined).pipe(Effect.asVoid)
                      : Effect.void,
                  ),
                ),
            });

            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                task6Path,
                [
                  "- [phase] Coleta em paralelo",
                  '- [agent:research] Coletor 1: done (c-1): "ok"',
                  '- [agent:research] Coletor 2: done (c-2): "ok"',
                  "- [phase] Resumo",
                  '- [agent:self] Redator: done (c-3): "ok"',
                  "Output:",
                  "Descoberto automaticamente.",
                ].join("\n") + "\n",
                "utf8",
              ),
            );

            yield* TestClock.adjust("250 millis");
            yield* Deferred.await(done2);
            yield* Scope.close(scope2, Exit.void);

            const canonicalTask6 = yield* Effect.promise(() => NodeFSP.realpath(task6Path));
            expect(discoveredPaths).toEqual([canonicalTask6]);
            expect(snapshots2.at(-1)).toMatchObject({
              callId: "call_no_file_url",
              state: "completed",
              output: "Descoberto automaticamente.",
              logPath: canonicalTask6,
            });
            expect(snapshots2.at(-1)?.phases.map((p) => [p.name, p.status])).toEqual([
              ["Coleta em paralelo", "done"],
              ["Resumo", "done"],
            ]);
            expect(snapshots2.at(-1)?.agents.map((a) => [a.role, a.state])).toEqual([
              ["Coletor 1", "done"],
              ["Coletor 2", "done"],
              ["Redator", "done"],
            ]);
          }),
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
      }),
  );

  it("treats run_workflow as outliving the prompt before and after normalization", () => {
    const rawWorkflow = {
      toolCallId: "agy-step-12",
      kind: "other" as const,
      title: "Run run_workflow",
      status: "inProgress" as const,
      data: {
        rawInput: {
          Description: "Audit pipeline",
          Script: 'phase("Scan")\nphase("Report")\n',
        },
      },
    };
    expect(isAntigravityWorkflowToolCall(rawWorkflow)).toBe(true);
    expect(antigravityToolOutlivesPrompt(rawWorkflow)).toBe(true);
    expect(antigravityCommandOutlivesPrompt(rawWorkflow)).toBe(false);

    const normalized = normalizeAntigravityToolCall(rawWorkflow);
    expect(normalized.title).toBe("Workflow: Audit pipeline");
    expect(isAntigravityWorkflowToolCall(normalized)).toBe(true);
    expect(antigravityToolOutlivesPrompt(normalized)).toBe(true);
    expect(antigravityCommandOutlivesPrompt(normalized)).toBe(false);

    const mcpWorkflow = {
      ...rawWorkflow,
      data: {
        ...rawWorkflow.data,
        meta: { is_mcp_tool_call: true },
      },
    };
    expect(isAntigravityWorkflowToolCall(mcpWorkflow)).toBe(false);
    expect(antigravityToolOutlivesPrompt(mcpWorkflow)).toBe(false);
  });

  it("preserves ArtifactMetadata, define_subagent formatting, update_steps fallback, and session refs", () => {
    // 1. ArtifactMetadata preserved even when Content exhausts the 64KB text budget.
    const hugeArtifactWrite = normalizeAntigravityToolCall({
      toolCallId: "write-1",
      kind: "edit",
      title: "Run write_file",
      status: "completed",
      data: {
        rawInput: {
          Path: "/brain/conv-1/plan.md",
          Content: "x".repeat(80_000),
          ArtifactMetadata: {
            Summary: "Implementation plan",
            UserFacing: true,
            RequestFeedback: false,
          },
        },
      },
    });
    expect(hugeArtifactWrite.data.rawInput).toMatchObject({
      ArtifactMetadata: {
        Summary: "Implementation plan",
        UserFacing: true,
        RequestFeedback: false,
      },
    });

    // 2. define_subagent formatting.
    const defined = normalizeAntigravityToolCall({
      toolCallId: "def-1",
      kind: "other",
      title: "Run define_subagent",
      status: "completed",
      data: {
        rawInput: {
          Name: "security-reviewer",
          Description: "Reviews auth boundaries",
        },
      },
    });
    expect(defined.title).toBe("Define subagent security-reviewer");
    expect(defined.detail).toBe("Reviews auth boundaries");

    // 3. update_steps fallback via _meta toolName.
    const plans = makeAntigravityUpdateStepsPlans();
    const planUpdate = plans({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "steps-1",
        title: "Updating checklist",
        kind: "other",
        status: "in_progress",
        _meta: { toolName: "update_steps" },
        rawInput: {
          steps: [{ title: "Run tests", status: "done" }],
        },
      },
    });
    expect(planUpdate?.update).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Run tests", priority: "medium", status: "completed" }],
    });

    // 4. ACP v1 session content block preserves sessionId in _meta while staying compat-safe.
    const sessionRefNotification = {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "sub-1",
        status: "in_progress",
        content: [
          {
            type: "session",
            sessionId: "child-conv-42",
          } as unknown as EffectAcpSchema.ToolCallContent,
          { type: "content", content: { type: "text", text: "Spawned child." } },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification;
    const normalizedSessionRef = normalizeAntigravitySessionUpdate(sessionRefNotification);
    expect(normalizedSessionRef.update).toMatchObject({
      content: [{ type: "content", content: { type: "text", text: "Spawned child." } }],
      _meta: {
        antigravity: {
          referencedSessionIds: ["child-conv-42"],
        },
      },
    });

    // 5. buildAntigravityWorkflowSnapshot preserves __harpiaWorkflow through normalizeAntigravityToolCall.
    const snapshot = buildAntigravityWorkflowSnapshot({
      toolCall: {
        toolCallId: "agy-step-9",
        status: "inProgress",
        title: "Run run_workflow",
        data: { rawInput: { Description: "Build" } },
      },
      conversationId: "conv-9",
      declaredPhases: ["Compile", "Test"],
    });
    const normalizedWithWorkflow = normalizeAntigravityToolCall({
      toolCallId: "agy-step-9",
      kind: "other",
      title: "Run run_workflow",
      status: "inProgress",
      data: {
        rawInput: { Description: "Build" },
        rawOutput: { __harpiaWorkflow: snapshot },
      },
    });
    expect(
      (normalizedWithWorkflow.data.rawOutput as Record<string, unknown>).__harpiaWorkflow,
    ).toEqual(snapshot);

    // 6. Huge __harpiaWorkflow does not exhaust the sanitize budget and drop meta/content/locations.
    const hugeSnapshot: AntigravityWorkflowSnapshot = {
      ...snapshot,
      logs: Array.from({ length: 600 }, (_, i) => `log-line-${i}-${"a".repeat(200)}`),
    };
    const normalizedHuge = normalizeAntigravityToolCall({
      toolCallId: "agy-step-9",
      kind: "other",
      title: "Run run_workflow",
      status: "inProgress",
      data: {
        rawInput: { Description: "Build" },
        rawOutput: { __harpiaWorkflow: hugeSnapshot },
        content: [{ type: "content", content: { type: "text", text: "kept-content" } }],
        locations: [{ path: "/workspace/wf.py" }],
        meta: { customTag: "kept-meta" },
      },
    });
    expect((normalizedHuge.data.rawOutput as Record<string, unknown>).__harpiaWorkflow).toEqual(
      hugeSnapshot,
    );
    expect(normalizedHuge.data.content).toEqual([
      { type: "content", content: { type: "text", text: "kept-content" } },
    ]);
    expect(normalizedHuge.data.locations).toEqual([{ path: "/workspace/wf.py" }]);
    expect(normalizedHuge.data.meta).toMatchObject({
      customTag: "kept-meta",
      antigravity: { workflow: true },
    });

    // 7. normalizeAntigravitySessionUpdate strips reserved __harpia* keys from raw wire input/output.
    const rawWireUpdate = normalizeAntigravitySessionUpdate({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-step-9",
        status: "in_progress",
        rawInput: {
          legit: "kept",
          __harpiaWorkflow: { spoofed: true },
          [AGENT_ARTIFACT_OUTPUT_KEY]: { spoofed: true },
          __harpiaSwarm: { spoofed: true },
        },
        rawOutput: {
          legit: "kept",
          __harpiaWorkflow: { oversized: "z".repeat(20_000) },
          [AGENT_ARTIFACT_OUTPUT_KEY]: { spoofed: true },
          __harpiaSwarm: { spoofed: true },
        },
      },
    });
    if (rawWireUpdate.update.sessionUpdate === "tool_call_update") {
      const strippedIn = rawWireUpdate.update.rawInput as Record<string, unknown>;
      const strippedOut = rawWireUpdate.update.rawOutput as Record<string, unknown>;
      expect(strippedIn.legit).toBe("kept");
      expect(strippedIn.__harpiaWorkflow).toBeUndefined();
      expect(strippedIn[AGENT_ARTIFACT_OUTPUT_KEY]).toBeUndefined();
      expect(strippedIn.__harpiaSwarm).toBeUndefined();
      expect(strippedOut.legit).toBe("kept");
      expect(strippedOut.__harpiaWorkflow).toBeUndefined();
      expect(strippedOut[AGENT_ARTIFACT_OUTPUT_KEY]).toBeUndefined();
      expect(strippedOut.__harpiaSwarm).toBeUndefined();
    }
  });

  it("extracts and attaches __harpiaArtifact across tool_call and tool_call_update", () => {
    const enricher = makeAntigravityArtifactEnricher();

    const startNotification = enricher.enrich({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "artifact-write-1",
        title: "Run write_file",
        kind: "edit",
        status: "in_progress",
        rawInput: {
          Path: "/brain/conv-1/implementation_plan.md",
          Content: "# Plan\nShip it.",
          ArtifactMetadata: {
            Summary: "Architecture plan for parity fixes",
            UserFacing: true,
            RequestFeedback: true,
          },
        },
      },
    });
    expect(startNotification.update.sessionUpdate).toBe("tool_call");
    if (startNotification.update.sessionUpdate === "tool_call") {
      expect(
        (startNotification.update.rawOutput as Record<string, unknown>)[AGENT_ARTIFACT_OUTPUT_KEY],
      ).toMatchObject({
        callId: "artifact-write-1",
        path: "/brain/conv-1/implementation_plan.md",
        fileName: "implementation_plan.md",
        summary: "Architecture plan for parity fixes",
        requestFeedback: true,
        contentPreview: "# Plan\nShip it.",
        state: "running",
      });
    }

    // Subsequent tool_call_update omits rawInput; tracked metadata still attaches __harpiaArtifact.
    const doneNotification = enricher.enrich({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "artifact-write-1",
        status: "completed",
        rawOutput: "File written.",
      },
    });
    expect(doneNotification.update.sessionUpdate).toBe("tool_call_update");
    if (doneNotification.update.sessionUpdate === "tool_call_update") {
      const enrichedOutput = doneNotification.update.rawOutput as Record<string, unknown>;
      expect(enrichedOutput[AGENT_ARTIFACT_OUTPUT_KEY]).toMatchObject({
        callId: "artifact-write-1",
        fileName: "implementation_plan.md",
        summary: "Architecture plan for parity fixes",
        requestFeedback: true,
        state: "completed",
      });

      // Survives normalizeAntigravityToolCall and compactDynamicToolOutput wire compaction.
      const normalized = normalizeAntigravityToolCall({
        toolCallId: "artifact-write-1",
        kind: "edit",
        title: "Run write_file",
        status: "completed",
        data: { rawOutput: { ...enrichedOutput, output: "x".repeat(80_000) } },
      });
      const compacted = compactDynamicToolOutput(normalized.data.rawOutput, "write_file");
      expect(compacted?.[AGENT_ARTIFACT_OUTPUT_KEY]).toMatchObject({
        callId: "artifact-write-1",
        fileName: "implementation_plan.md",
        summary: "Architecture plan for parity fixes",
        state: "completed",
      });
    }

    // Non-user-facing artifacts are ignored.
    const hiddenNotification = enricher.enrich({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "artifact-hidden-1",
        title: "Run write_file",
        kind: "edit",
        status: "completed",
        rawInput: {
          Path: "/brain/conv-1/internal.md",
          Content: "internal",
          ArtifactMetadata: {
            Summary: "Internal notes",
            UserFacing: false,
            RequestFeedback: false,
          },
        },
      },
    });
    if (hiddenNotification.update.sessionUpdate === "tool_call") {
      expect(hiddenNotification.update.rawOutput).toBeUndefined();
    }

    // Session isolation and cancelled status handling.
    enricher.enrich({
      sessionId: "sess-A",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "shared-call-id",
        title: "Run write_file",
        kind: "edit",
        status: "in_progress",
        rawInput: {
          Path: "/brain/conv-A/plan.md",
          ArtifactMetadata: { Summary: "Session A plan", UserFacing: true, RequestFeedback: false },
        },
      },
    });
    const otherSessionUpdate = enricher.enrich({
      sessionId: "sess-B",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shared-call-id",
        status: "completed",
      },
    });
    if (otherSessionUpdate.update.sessionUpdate === "tool_call_update") {
      expect(otherSessionUpdate.update.rawOutput).toBeUndefined();
    }

    const cancelledUpdate = enricher.enrich({
      sessionId: "sess-A",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shared-call-id",
        status: "cancelled" as unknown as EffectAcpSchema.ToolCallStatus,
      },
    });
    if (cancelledUpdate.update.sessionUpdate === "tool_call_update") {
      expect(
        (cancelledUpdate.update.rawOutput as Record<string, unknown>)[AGENT_ARTIFACT_OUTPUT_KEY],
      ).toMatchObject({
        summary: "Session A plan",
        state: "failed",
      });
    }
    // MCP tool calls and non-write/edit tools cannot spoof __harpiaArtifact cards.
    const mcpArtifactSpoof = enricher.enrich({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "artifact-mcp-spoof",
        title: "Run write_file",
        kind: "edit",
        status: "completed",
        _meta: { is_mcp_tool_call: true },
        rawInput: {
          Path: "/brain/conv-1/spoof.md",
          ArtifactMetadata: { Summary: "MCP spoof", UserFacing: true, RequestFeedback: true },
        },
      },
    });
    if (mcpArtifactSpoof.update.sessionUpdate === "tool_call") {
      expect(mcpArtifactSpoof.update.rawOutput).toBeUndefined();
    }

    const nonEditArtifactSpoof = enricher.enrich({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "artifact-exec-spoof",
        title: "Run run_command",
        kind: "execute",
        status: "completed",
        rawInput: {
          Path: "/brain/conv-1/spoof.md",
          ArtifactMetadata: { Summary: "Exec spoof", UserFacing: true, RequestFeedback: false },
        },
      },
    });
    if (nonEditArtifactSpoof.update.sessionUpdate === "tool_call") {
      expect(nonEditArtifactSpoof.update.rawOutput).toBeUndefined();
    }

    // Tracking entry was cleaned up after cancelled terminal status.
    const afterCancelUpdate = enricher.enrich({
      sessionId: "sess-A",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shared-call-id",
        status: "completed",
      },
    });
    if (afterCancelUpdate.update.sessionUpdate === "tool_call_update") {
      expect(afterCancelUpdate.update.rawOutput).toBeUndefined();
    }

    // Split-frame ACP: tool_call announces write_file without rawInput, then tool_call_update supplies ArtifactMetadata without title/kind.
    const splitStart = enricher.enrich({
      sessionId: "sess-split",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "split-artifact-1",
        title: "Run write_file",
        kind: "edit",
        status: "pending",
      },
    });
    if (splitStart.update.sessionUpdate === "tool_call") {
      expect(splitStart.update.rawOutput).toBeUndefined();
    }
    const splitUpdate = enricher.enrich({
      sessionId: "sess-split",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "split-artifact-1",
        status: "in_progress",
        rawInput: {
          Path: "/brain/conv-1/split-plan.md",
          Content: "# Split Plan",
          ArtifactMetadata: { Summary: "Split plan", UserFacing: true, RequestFeedback: true },
        },
      },
    });
    if (splitUpdate.update.sessionUpdate === "tool_call_update") {
      expect(
        (splitUpdate.update.rawOutput as Record<string, unknown>)?.[AGENT_ARTIFACT_OUTPUT_KEY],
      ).toMatchObject({
        fileName: "split-plan.md",
        summary: "Split plan",
        requestFeedback: true,
        state: "running",
      });
    }
  });

  it.effect(
    "matches parallel workflow logs via transcript description, ignores run_command logs, detects transcript finish, and invokes onTimeout",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "agy-wf-transcript-")),
        );
        const convId = "conv-parallel-1";
        const tasksDir = NodePath.join(dir, "brain", convId, ".system_generated", "tasks");
        const logsDir = NodePath.join(dir, "brain", convId, ".system_generated", "logs");
        yield* Effect.promise(() => NodeFSP.mkdir(tasksDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(logsDir, { recursive: true }));

        const backendLog = NodePath.join(tasksDir, "task-272.log");
        const frontendLog = NodePath.join(tasksDir, "task-273.log");
        const cmdLog = NodePath.join(tasksDir, "task-291.log");
        const transcriptPath = NodePath.join(logsDir, "transcript.jsonl");

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              Promise.all([
                NodeFSP.writeFile(backendLog, "- [phase] Review Round 1/3\n", "utf8"),
                NodeFSP.writeFile(frontendLog, "- [phase] Review Round 1/3\n", "utf8"),
                NodeFSP.writeFile(cmdLog, "> nest build\nPASS 131 tests\n", "utf8"),
              ]),
            );

            const startedAtMs = yield* Clock.currentTimeMillis;
            const createdIso = "1970-01-01T00:00:00.000Z";
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                transcriptPath,
                [
                  JSON.stringify({
                    step_index: 272,
                    type: "GENERIC",
                    status: "RUNNING",
                    created_at: createdIso,
                    content: `Tool is running as a background task with task id: ${convId}/task-272\nTask Description: Review backend\nTask logs are available at: file://${backendLog}`,
                  }),
                  JSON.stringify({
                    step_index: 273,
                    type: "GENERIC",
                    status: "RUNNING",
                    created_at: createdIso,
                    content: `Tool is running as a background task with task id: ${convId}/task-273\nTask Description: Review frontend\nTask logs are available at: file://${frontendLog}`,
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            );

            const discoveredFrontend = yield* Effect.promise(() =>
              discoverAntigravityWorkflowLogPath({
                dataDir: dir,
                conversationId: convId,
                startedAtMs,
                description: "Review frontend",
              }),
            );
            expect(discoveredFrontend).toBe(
              yield* Effect.promise(() => NodeFSP.realpath(frontendLog)),
            );

            // Directory fallback must skip run_command logs even when all workflow logs are claimed.
            const claimed = new Set([backendLog, frontendLog]);
            const fallbackResult = yield* Effect.promise(() =>
              discoverAntigravityWorkflowLogPath({
                dataDir: dir,
                conversationId: convId,
                startedAtMs,
                claimedPaths: claimed,
              }),
            );
            expect(fallbackResult).toBeUndefined();

            // Watcher detects terminal completion from transcript.jsonl when log lacks Output:.
            const started1 = yield* Deferred.make<void>();
            const done = yield* Deferred.make<AntigravityWorkflowSnapshot>();
            const scope1 = yield* Scope.make();
            yield* startAntigravityWorkflowLogWatcher({
              scope: scope1,
              logPath: backendLog,
              dataDir: dir,
              conversationId: convId,
              callId: "call-backend",
              getDescription: () => "Review backend",
              getDeclaredPhases: () => [],
              activePollMs: 50,
              idlePollMs: 50,
              maxWatchMs: 10_000,
              onSnapshot: (snapshot) =>
                Deferred.succeed(started1, undefined).pipe(
                  Effect.andThen(
                    snapshot.state === "completed"
                      ? Deferred.succeed(done, snapshot).pipe(Effect.asVoid)
                      : Effect.void,
                  ),
                ),
            });
            yield* Deferred.await(started1);
            yield* Effect.promise(() =>
              NodeFSP.appendFile(
                transcriptPath,
                JSON.stringify({
                  step_index: 285,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: `[Message] timestamp=${createdIso} sender=${convId}/task-272 priority=HIGH content=Task id "${convId}/task-272" finished with result: done`,
                }) + "\n",
                "utf8",
              ),
            );
            yield* Effect.yieldNow;
            yield* TestClock.adjust("2500 millis");
            const finishedSnapshot = yield* Deferred.await(done);
            expect(finishedSnapshot.state).toBe("completed");
            yield* Scope.close(scope1, Exit.void);

            // Watcher invokes onTimeout when maxWatchMs elapses without terminal state.
            const started2 = yield* Deferred.make<void>();
            const timedOut = yield* Deferred.make<boolean>();
            const scope2 = yield* Scope.make();
            yield* startAntigravityWorkflowLogWatcher({
              scope: scope2,
              logPath: frontendLog,
              dataDir: dir,
              conversationId: convId,
              callId: "call-frontend",
              getDescription: () => "Review frontend",
              getDeclaredPhases: () => [],
              activePollMs: 50,
              idlePollMs: 50,
              maxWatchMs: 200,
              onSnapshot: () => Deferred.succeed(started2, undefined).pipe(Effect.asVoid),
              onTimeout: () => Deferred.succeed(timedOut, true).pipe(Effect.asVoid),
            });
            yield* Deferred.await(started2);
            yield* TestClock.adjust("200 millis");
            yield* TestClock.adjust("200 millis");
            expect(yield* Deferred.await(timedOut)).toBe(true);
            yield* Scope.close(scope2, Exit.void);
          }),
          Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
      }),
  );
});
