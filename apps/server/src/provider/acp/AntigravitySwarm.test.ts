// oxlint-disable effecttsgo/node-builtin-import -- creates temporary swarm plan, members, and screenshot fixtures on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { readAgentSwarmSnapshot } from "@harpia/shared/agentSwarm";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
} from "./AntigravityProtocol.ts";
import {
  AGENT_SWARM_OUTPUT_KEY,
  confineSwarmScreenshots,
  makeAntigravitySwarmEnricher,
  parseSwarmScreenshotsFromText,
  readAntigravitySwarmMembers,
  readAntigravitySwarmPlan,
  type AntigravitySwarmSnapshot,
} from "./AntigravitySwarm.ts";

function getSwarmSnapshot(
  notification: EffectAcpSchema.SessionNotification,
): AntigravitySwarmSnapshot | undefined {
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return undefined;
  }
  const rawOutput = update.rawOutput;
  if (rawOutput === null || typeof rawOutput !== "object" || Array.isArray(rawOutput)) {
    return undefined;
  }
  return (rawOutput as Record<string, unknown>)[AGENT_SWARM_OUTPUT_KEY] as
    | AntigravitySwarmSnapshot
    | undefined;
}

describe("AntigravitySwarm", () => {
  it.effect(
    "reads valid plan.json and members.json and rejects traversal, symlinks, and oversized files",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-swarm-read-")),
        );
        const dataDir = NodePath.join(root, "data");
        const convId = "conv-123";
        const swarmDir = NodePath.join(dataDir, "brain", convId, ".system_generated", "swarm");
        const outsideDir = NodePath.join(root, "outside");

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(() => NodeFSP.mkdir(swarmDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));

            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(swarmDir, "plan.json"),
                JSON.stringify({
                  goal: {
                    title: "Fix Hub split pane layouts",
                    line: "Audit, fix, then verify in both themes.",
                  },
                  tasks: {
                    auditor: "Audit split panes across states",
                    fixer: "Put split panes in one card",
                  },
                  threads: [
                    {
                      id: "t-split",
                      title: "Split pane cards",
                      goal: "Panes share one card with clean headers.",
                      tasks: ["auditor", "fixer"],
                    },
                  ],
                }),
                "utf8",
              ),
            );

            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(swarmDir, "members.json"),
                JSON.stringify({
                  members: {
                    coordinator: {
                      conversation_id: convId,
                      role: "coordinator",
                      wake_mode: "working",
                    },
                    auditor: {
                      conversation_id: "conv-auditor",
                      role: "worker",
                      model: "gemini-pro",
                      wake_mode: "working",
                      desired_state: "RUNNING",
                    },
                    fixer: {
                      conversation_id: "conv-fixer",
                      role: "worker",
                      wake_mode: "mentions",
                    },
                    retired: {
                      conversation_id: "conv-retired",
                      role: "worker",
                      killed: true,
                    },
                  },
                }),
                "utf8",
              ),
            );

            const plan = yield* readAntigravitySwarmPlan(dataDir, convId);
            expect(plan).toEqual({
              goal: {
                title: "Fix Hub split pane layouts",
                line: "Audit, fix, then verify in both themes.",
              },
              tasks: {
                auditor: "Audit split panes across states",
                fixer: "Put split panes in one card",
              },
              threads: [
                {
                  id: "t-split",
                  title: "Split pane cards",
                  goal: "Panes share one card with clean headers.",
                  tasks: ["auditor", "fixer"],
                },
              ],
            });

            const members = yield* readAntigravitySwarmMembers(dataDir, convId);
            expect(members).toEqual([
              {
                name: "auditor",
                role: "worker",
                model: "gemini-pro",
                state: "working",
                conversationId: "conv-auditor",
              },
              {
                name: "fixer",
                role: "worker",
                state: "waiting",
                conversationId: "conv-fixer",
              },
              {
                name: "retired",
                role: "worker",
                state: "killed",
                conversationId: "conv-retired",
              },
            ]);

            // Traversal conversation IDs must be rejected.
            expect(yield* readAntigravitySwarmPlan(dataDir, "../outside")).toBeUndefined();
            expect(yield* readAntigravitySwarmMembers(dataDir, "..")).toEqual([]);

            // Symlink escape outside brain/ must be rejected.
            const escapeConvDir = NodePath.join(
              dataDir,
              "brain",
              "conv-symlink",
              ".system_generated",
              "swarm",
            );
            yield* Effect.promise(() => NodeFSP.mkdir(escapeConvDir, { recursive: true }));
            const outsidePlan = NodePath.join(outsideDir, "secret-plan.json");
            yield* Effect.promise(() =>
              NodeFSP.writeFile(outsidePlan, JSON.stringify({ goal: { title: "Leaked" } }), "utf8"),
            );
            yield* Effect.promise(() =>
              NodeFSP.symlink(outsidePlan, NodePath.join(escapeConvDir, "plan.json")),
            );
            expect(yield* readAntigravitySwarmPlan(dataDir, "conv-symlink")).toBeUndefined();

            // Oversized JSON (> 256KB) must be rejected.
            const bigConvDir = NodePath.join(
              dataDir,
              "brain",
              "conv-big",
              ".system_generated",
              "swarm",
            );
            yield* Effect.promise(() => NodeFSP.mkdir(bigConvDir, { recursive: true }));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(bigConvDir, "plan.json"),
                JSON.stringify({ goal: { title: "x".repeat(260 * 1024) } }),
                "utf8",
              ),
            );
            expect(yield* readAntigravitySwarmPlan(dataDir, "conv-big")).toBeUndefined();
          }),
          Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
        );
      }),
  );

  it.effect("parses Screenshot lines and confines them strictly within dataDir/brain/", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-swarm-shots-")),
      );
      const dataDir = NodePath.join(root, "data");
      const brainConvDir = NodePath.join(dataDir, "brain", "worker-1");
      const outsideDir = NodePath.join(root, "outside");

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* Effect.promise(() => NodeFSP.mkdir(brainConvDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(outsideDir, { recursive: true }));

          const validShot = NodePath.join(brainConvDir, "before.png");
          const nonImageFile = NodePath.join(brainConvDir, "notes.json");
          const outsideShot = NodePath.join(outsideDir, "secret.png");
          const symlinkShot = NodePath.join(brainConvDir, "escape.png");
          yield* Effect.promise(() => NodeFSP.writeFile(validShot, "png-bytes", "utf8"));
          yield* Effect.promise(() => NodeFSP.writeFile(nonImageFile, '{"secret":true}', "utf8"));
          yield* Effect.promise(() => NodeFSP.writeFile(outsideShot, "secret-bytes", "utf8"));
          yield* Effect.promise(() => NodeFSP.symlink(outsideShot, symlinkShot));

          const text = [
            "Finished initial pass.",
            `Screenshot: ${validShot} | Split pane header fixed`,
            `Screenshot: ${nonImageFile} | Non-image rejected`,
            `Screenshot: file://${brainConvDir}/%2e%2e/%2e%2e/outside/secret.png | Encoded traversal rejected`,
            `Screenshot: ${outsideShot} | Should be dropped`,
            `Screenshot: ${symlinkShot} | Symlink escape dropped`,
            `Screenshot: ${brainConvDir}/../../outside/secret.png | Traversal dropped`,
          ].join("\n");

          const parsed = parseSwarmScreenshotsFromText(text, {
            workerName: "fixer",
            channel: "ui",
          });
          expect(parsed).toHaveLength(6);

          const confined = yield* confineSwarmScreenshots(parsed, dataDir);
          const expectedCanonical = yield* Effect.promise(() => NodeFSP.realpath(validShot));
          expect(confined).toEqual([
            {
              path: expectedCanonical,
              caption: "Split pane header fixed",
              workerName: "fixer",
              channel: "ui",
            },
          ]);
        }),
        Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
      );
    }),
  );

  it.effect(
    "aggregates swarm title, add, post_message (#channel), and kill into __harpiaSwarm",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-swarm-enrich-")),
        );
        const dataDir = NodePath.join(root, "data");
        const convId = "session-swarm-1";
        const swarmDir = NodePath.join(dataDir, "brain", convId, ".system_generated", "swarm");
        const shotPath = NodePath.join(dataDir, "brain", convId, "after.png");

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(() => NodeFSP.mkdir(swarmDir, { recursive: true }));
            yield* Effect.promise(() => NodeFSP.writeFile(shotPath, "png-data", "utf8"));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(swarmDir, "plan.json"),
                JSON.stringify({
                  goal: { title: "Ship Swarm Overview", line: "Live board + roster." },
                  tasks: { builder: "Build panel" },
                  threads: [{ id: "t1", title: "UI", tasks: ["builder"] }],
                }),
                "utf8",
              ),
            );

            const enricher = makeAntigravitySwarmEnricher({
              dataDir,
              getConversationId: () => convId,
            });

            // MCP tool calls must not be enriched.
            const mcpNotification: EffectAcpSchema.SessionNotification = {
              sessionId: convId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-mcp",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "title", title: "Should Ignore" },
                _meta: { is_mcp_tool_call: true },
              },
            };
            expect(getSwarmSnapshot(yield* enricher.enrich(mcpNotification))).toBeUndefined();

            // 1. swarm title
            const afterTitle = yield* enricher.enrich({
              sessionId: convId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-title",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "title", title: "Swarm Overview Rollout" },
              },
            });
            const titleSnap = getSwarmSnapshot(afterTitle);
            expect(titleSnap?.title).toBe("Swarm Overview Rollout");
            expect(titleSnap?.goal?.title).toBe("Ship Swarm Overview");
            expect(titleSnap?.threads).toHaveLength(1);

            // 2. swarm add (in_progress then completed update without repeating title)
            yield* enricher.enrich({
              sessionId: convId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-add",
                title: "Running swarm",
                kind: "other",
                status: "in_progress",
                rawInput: { action: "add", name: "builder", model: "gemini-pro" },
              },
            });
            const afterAdd = yield* enricher.enrich({
              sessionId: convId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "call-add",
                status: "completed",
                rawOutput: { conversation_id: "child-builder-1", model: "gemini-pro" },
              },
            });
            const addSnap = getSwarmSnapshot(afterAdd);
            expect(addSnap?.workers).toEqual([
              {
                name: "builder",
                model: "gemini-pro",
                state: "working",
                conversationId: "child-builder-1",
                task: "Build panel",
              },
            ]);
            expect(addSnap?.state).toBe("running");

            // 3. post_message to #design with a valid screenshot line
            const afterPost = yield* enricher.enrich({
              sessionId: convId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-post",
                title: "Run post_message",
                kind: "other",
                status: "completed",
                rawInput: {
                  channel: "#design",
                  message: `Updated layout.\nScreenshot: ${shotPath} | Final layout`,
                },
              },
            });
            const postSnap = getSwarmSnapshot(afterPost);
            expect(postSnap?.channels).toEqual(["main", "design"]);
            expect(postSnap?.messages).toHaveLength(1);
            expect(postSnap?.messages[0]?.sender).toBe("coordinator");
            expect(postSnap?.messages[0]?.channel).toBe("design");
            expect(postSnap?.messages[0]?.body).toContain("Updated layout.");
            expect(postSnap?.screenshots).toHaveLength(1);
            expect(postSnap?.screenshots[0]?.caption).toBe("Final layout");
            expect(postSnap?.screenshots[0]?.workerName).toBe("coordinator");

            // Round-trip through shared readAgentSwarmSnapshot preserves messages, screenshots, and state.
            const sharedSnap = readAgentSwarmSnapshot(postSnap);
            expect(sharedSnap).toBeDefined();
            expect(sharedSnap?.state).toBe("running");
            expect(sharedSnap?.messages).toHaveLength(1);
            expect(sharedSnap?.messages[0]).toMatchObject({
              sender: "coordinator",
              channel: "design",
              body: `Updated layout.\nScreenshot: ${shotPath} | Final layout`,
            });
            expect(sharedSnap?.screenshots).toHaveLength(1);
            expect(sharedSnap?.screenshots[0]).toMatchObject({
              caption: "Final layout",
              workerName: "coordinator",
            });

            // 4. swarm kill marks worker killed and state completed
            const afterKill = yield* enricher.enrich({
              sessionId: convId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-kill",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "kill", name: "@builder" },
              },
            });
            const killSnap = getSwarmSnapshot(afterKill);
            expect(killSnap?.workers[0]?.state).toBe("killed");
            expect(killSnap?.state).toBe("completed");
            expect(readAgentSwarmSnapshot(killSnap)?.state).toBe("completed");
          }),
          Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
        );
      }),
  );

  it.effect("clamps malformed large n in swarm add at 64 workers", () =>
    Effect.gen(function* () {
      const enricher = makeAntigravitySwarmEnricher();
      const result = yield* enricher.enrich({
        sessionId: "conv-clamp",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-clamp",
          title: "Run swarm",
          kind: "other",
          status: "completed",
          rawInput: { action: "add", name: "worker", n: 99_999 },
        },
      });
      const snap = getSwarmSnapshot(result);
      expect(snap?.workers).toHaveLength(64);
      expect(snap?.workers[0]?.name).toBe("worker-1");
      expect(snap?.workers[63]?.name).toBe("worker-64");
    }),
  );

  it("preserves __harpiaSwarm across normalizeAntigravityToolCall without exhausting budget, and sanitizes raw wire updates", () => {
    const snapshot: AntigravitySwarmSnapshot = {
      callId: "call-swarm-1",
      conversationId: "conv-1",
      title: "Parity Swarm",
      goal: { title: "Parity Swarm", line: "Ship overview" },
      tasks: { worker1: "Implement backend" },
      threads: [{ id: "t1", title: "Backend", tasks: ["worker1"] }],
      workers: [{ name: "worker1", state: "working", model: "gemini-pro" }],
      messages: Array.from({ length: 50 }, (_, i) => ({
        id: `m-${i}`,
        sender: "coordinator",
        channel: "main",
        body: `Message ${i} ${"k".repeat(200)}`,
        timestamp: "2026-12-15T19:00:00.000Z",
      })),
      screenshots: [],
      channels: ["main"],
      state: "running",
      updatedAt: "2026-12-15T19:00:00.000Z",
    };

    // Raw wire session updates must strip reserved __harpiaSwarm from input and output.
    const normalizedUpdate = normalizeAntigravitySessionUpdate({
      sessionId: "conv-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-swarm-1",
        title: "Run swarm",
        kind: "other",
        status: "completed",
        rawInput: {
          action: "status",
          [AGENT_SWARM_OUTPUT_KEY]: { spoofed: true },
        },
        rawOutput: {
          hugeNoise: "x".repeat(70_000),
          [AGENT_SWARM_OUTPUT_KEY]: { oversized: "z".repeat(20_000) },
        },
      },
    });
    expect(getSwarmSnapshot(normalizedUpdate)).toBeUndefined();
    if (normalizedUpdate.update.sessionUpdate === "tool_call_update") {
      expect(
        (normalizedUpdate.update.rawInput as Record<string, unknown>)[AGENT_SWARM_OUTPUT_KEY],
      ).toBeUndefined();
    }

    // normalizeAntigravityToolCall strips __harpiaSwarm before sanitization so meta/content/locations survive.
    const normalizedToolCall = normalizeAntigravityToolCall({
      toolCallId: "call-swarm-1",
      title: "Run swarm",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { action: "status" },
        rawOutput: {
          hugeNoise: "y".repeat(70_000),
          [AGENT_SWARM_OUTPUT_KEY]: snapshot,
        },
        content: [{ type: "content", content: { type: "text", text: "kept-content" } }],
        locations: [{ path: "/workspace/swarm.ts" }],
        meta: { customTag: "kept-meta" },
      },
    });
    expect(
      (normalizedToolCall.data.rawOutput as Record<string, unknown>)[AGENT_SWARM_OUTPUT_KEY],
    ).toEqual(snapshot);
    expect(normalizedToolCall.data.content).toEqual([
      { type: "content", content: { type: "text", text: "kept-content" } },
    ]);
    expect(normalizedToolCall.data.locations).toEqual([{ path: "/workspace/swarm.ts" }]);
    expect(normalizedToolCall.data.meta).toMatchObject({ customTag: "kept-meta" });
  });

  it.effect(
    "isolates swarm state per session, guards failed/cancelled mutations, preserves disk member states, skips coordinator model, and deduplicates id-less read_board messages",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-swarm-fixes-")),
        );
        const dataDir = NodePath.join(root, "data");
        const convA = "session-A";
        const swarmDirA = NodePath.join(dataDir, "brain", convA, ".system_generated", "swarm");

        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(() => NodeFSP.mkdir(swarmDirA, { recursive: true }));
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(swarmDirA, "members.json"),
                JSON.stringify({
                  members: {
                    auditor: {
                      conversation_id: "conv-auditor",
                      role: "worker",
                      wake_mode: "mentions",
                    },
                  },
                }),
                "utf8",
              ),
            );

            const enricher = makeAntigravitySwarmEnricher({ dataDir });

            // 1. Authoritative diskMembers state ("waiting") is NOT overwritten by optimistic add.
            const afterAdd = yield* enricher.enrich({
              sessionId: convA,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-add-auditor",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "add", name: "auditor", model: "gemini-pro" },
              },
            });
            expect(getSwarmSnapshot(afterAdd)?.workers).toEqual([
              {
                name: "auditor",
                role: "worker",
                model: "gemini-pro",
                state: "waiting",
                conversationId: "conv-auditor",
              },
            ]);

            // 2. Failed and cancelled swarm mutations must NOT mutate state, and return state "failed".
            const failedTitle = yield* enricher.enrich({
              sessionId: convA,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-failed-title",
                title: "Run swarm",
                kind: "other",
                status: "failed",
                rawInput: { action: "title", title: "Bad Title" },
              },
            });
            expect(getSwarmSnapshot(failedTitle)?.title).toBe("Swarm");
            expect(getSwarmSnapshot(failedTitle)?.state).toBe("failed");

            const cancelledKill = yield* enricher.enrich({
              sessionId: convA,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-cancelled-kill",
                title: "Run swarm",
                kind: "other",
                status: "cancelled" as unknown as EffectAcpSchema.ToolCallStatus,
                rawInput: { action: "kill", name: "auditor" },
              },
            });
            expect(getSwarmSnapshot(cancelledKill)?.state).toBe("failed");
            expect(getSwarmSnapshot(cancelledKill)?.workers[0]?.state).toBe("waiting");

            // 3. swarm model targeting coordinator must be skipped.
            const coordinatorModel = yield* enricher.enrich({
              sessionId: convA,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-model-coord",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "model", name: "@coordinator", model: "gemini-ultra" },
              },
            });
            expect(
              getSwarmSnapshot(coordinatorModel)?.workers.some((w) => w.name === "coordinator"),
            ).toBe(false);

            // 4. Id-less read_board messages are deduplicated by (sender, channel, body, timestamp).
            const boardMessages = [
              {
                author: "auditor",
                channel: "main",
                text: "Done",
                timestamp: "2026-12-15T19:00:00Z",
              },
              { author: "auditor", channel: "main", text: "No timestamp" },
            ];
            yield* enricher.enrich({
              sessionId: convA,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-read-1",
                title: "Run read_board",
                kind: "read",
                status: "completed",
                rawOutput: { messages: boardMessages },
              },
            });
            const secondRead = yield* enricher.enrich({
              sessionId: convA,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-read-2",
                title: "Run read_board",
                kind: "read",
                status: "completed",
                rawOutput: { messages: boardMessages },
              },
            });
            expect(getSwarmSnapshot(secondRead)?.messages).toHaveLength(2);

            // 5. Session B has completely isolated state from Session A.
            const sessionB = yield* enricher.enrich({
              sessionId: "session-B",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call-b-title",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "title", title: "Session B Swarm" },
              },
            });
            const snapB = getSwarmSnapshot(sessionB);
            expect(snapB?.title).toBe("Session B Swarm");
            expect(snapB?.workers).toEqual([]);
            expect(snapB?.messages).toEqual([]);
          }),
          Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
        );
      }),
  );

  it.effect("filters prototype pollution keys in plan.json and enforces truncation caps", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-swarm-proto-")),
      );
      const dataDir = NodePath.join(root, "data");
      const convId = "conv-proto";
      const swarmDir = NodePath.join(dataDir, "brain", convId, ".system_generated", "swarm");

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* Effect.promise(() => NodeFSP.mkdir(swarmDir, { recursive: true }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(swarmDir, "plan.json"),
              '{"tasks":{"__proto__":"bad","constructor":"bad","prototype":"bad","safe":"' +
                "t".repeat(1000) +
                '"}}',
              "utf8",
            ),
          );

          const plan = yield* readAntigravitySwarmPlan(dataDir, convId);
          expect(plan).toBeDefined();
          expect(Object.keys(plan?.tasks ?? {})).toEqual(["safe"]);
          expect(plan?.tasks.safe?.length).toBeLessThanOrEqual(512);

          const enricher = makeAntigravitySwarmEnricher({ dataDir });
          const longPost = yield* enricher.enrich({
            sessionId: convId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call-long-post",
              title: "Run post_message",
              kind: "other",
              status: "completed",
              rawInput: {
                channel: "main",
                message: "b".repeat(5000),
              },
            },
          });
          expect(getSwarmSnapshot(longPost)?.messages[0]?.body.length).toBeLessThanOrEqual(2048);

          const shots = parseSwarmScreenshotsFromText(
            `Screenshot: /tmp/a.png | ${"c".repeat(1000)}`,
          );
          expect(shots[0]?.caption.length).toBeLessThanOrEqual(512);
        }),
        Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
      );
    }),
  );
});
