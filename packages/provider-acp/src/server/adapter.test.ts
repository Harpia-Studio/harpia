import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@harpia/contracts";

import {
  acpMcpContext,
  acpPerTurnPromptUsage,
  acpUnnamedTextEndsInsideCode,
  resolveAcpUserTextWithSkills,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("acpPerTurnPromptUsage", () => {
  it("marks missing usage as unavailable and maps completed/partial per-turn counters", () => {
    expect(acpPerTurnPromptUsage(undefined, false, "completed")).toEqual({
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
    expect(
      acpPerTurnPromptUsage(
        {
          totalTokens: 150,
          inputTokens: 100,
          outputTokens: 50,
          cachedReadTokens: 40,
          cachedWriteTokens: 20,
          thoughtTokens: 10,
        },
        true,
        "completed",
      ),
    ).toEqual({
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: true,
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 40,
      cacheCreationTokens: 20,
      reasoningTokens: 10,
    });
    expect(
      acpPerTurnPromptUsage(
        {
          totalTokens: 100,
          inputTokens: 60,
          outputTokens: 40,
          cachedReadTokens: 30,
          cachedWriteTokens: 80,
          thoughtTokens: 99,
        },
        false,
        "interrupted",
        true,
      ),
    ).toEqual({
      usageScope: "main_agent",
      usageStatus: "partial",
      hasSubagents: false,
      inputTokens: 90,
      outputTokens: 40,
      cachedInputTokens: 30,
      cacheCreationTokens: 60,
      reasoningTokens: 40,
    });
  });
});

describe("resolveAcpUserTextWithSkills", () => {
  it("preserves custom flavor.rewriteUserText while blocking disabledSkills and injecting slashOnlySkills", async () => {
    const result = await Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const skillPath = path.join(dir, "SKILL.md");
      yield* fs.writeFileString(
        skillPath,
        "---\nname: release\n---\n\nFollow release checklist.\n",
      );

      return yield* resolveAcpUserTextWithSkills({
        text: "Run $release and $blocked",
        turnInput: {} as never,
        rewriteUserText: (text) => Effect.succeed(`[rewritten] ${text}`),
        tools: {
          servers: [],
          disabledSkills: ["blocked"],
          slashOnlySkills: [{ name: "release", path: skillPath }],
          fingerprint: "fp",
        },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

    expect(result).toContain("[rewritten] Run $release and blocked");
    expect(result).toContain("Follow release checklist.");
  });
});
