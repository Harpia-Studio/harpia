import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProjectPolicyService from "../../../policy/ProjectPolicyService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import { layer, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect(
  "harpia_thread_search denies cross-project queries when peer_message policy denies the target project",
  () =>
    Effect.gen(function* () {
      const callerProjectId = ProjectId.make("project:mcp-test");
      const deniedProjectId = ProjectId.make("project:beta");
      const callerThreadId = ThreadId.make("thread:alpha-caller");
      const searchCalls: Array<ProjectId | undefined> = [];

      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env:test"),
        requestNamespace: "session:alpha",
        thread: {
          threadId: callerThreadId,
          providerSessionId: "session:alpha",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        tokenKind: "agent-cli",
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const unused = () => Effect.die("unused");
      const policyLayer = Layer.succeed(ProjectPolicyService.ProjectPolicyService, {
        getSnapshot: unused,
        upsertRule: unused,
        deleteRule: unused,
        updatePeerGuard: unused,
        decideApproval: unused,
        checkGuardHook: unused,
        installGuardHook: unused,
        uninstallGuardHook: unused,
        evaluateAction: (input) =>
          Effect.succeed(
            input.actionKind === "peer_message" && input.projectId === deniedProjectId
              ? {
                  decision: "deny" as const,
                  matchedRuleId: "rule:deny-beta",
                  matchedRuleName: "Deny beta",
                  reason: "Cross-project peer access to project:beta is denied by policy.",
                  approvalId: null,
                  approvedByGrant: false,
                }
              : {
                  decision: "allow" as const,
                  matchedRuleId: null,
                  matchedRuleName: null,
                  reason: "Allowed.",
                  approvalId: null,
                  approvedByGrant: false,
                },
          ),
      });

      const dependencies = Layer.mergeAll(
        NodeCrypto.layer,
        liveThreadsLayer,
        policyLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        Layer.succeed(ThreadSearch.ThreadSearch, {
          search: unused,
          searchOlderSettled: unused,
          searchThreads: (input) => {
            searchCalls.push(input.projectId);
            return Effect.succeed({ matches: [] });
          },
        }),
      );

      const toolkit = yield* ThreadToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layer).pipe(Layer.provide(dependencies))),
      );

      const deniedEvents = yield* toolkit
        .handle("harpia_thread_search", {
          query: "secret",
          projectId: deniedProjectId,
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      const denied = deniedEvents.at(-1);
      expect(denied?.isFailure).toBe(true);
      expect(denied?.result).toMatchObject({
        code: "capability_denied",
        message: "Cross-project peer access to project:beta is denied by policy.",
      });
      expect(searchCalls).toEqual([]);

      const sameProjectEvents = yield* toolkit
        .handle("harpia_thread_search", { query: "status" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      const sameProject = sameProjectEvents.at(-1);
      expect(sameProject?.isFailure).toBe(false);
      expect(sameProject?.result).toMatchObject({ matches: [] });
      expect(searchCalls).toEqual([callerProjectId]);
    }),
);
