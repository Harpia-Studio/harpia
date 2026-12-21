import { assert, describe, it } from "@effect/vitest";

import {
  HARPIA_ACP_MCP_FALLBACK_INSTRUCTIONS,
  HARPIA_BROWSER_TOOL_INSTRUCTIONS,
  HARPIA_DEVICE_TOOL_INSTRUCTIONS,
  HARPIA_ORCHESTRATION_INSTRUCTIONS,
  harpiaAcpPromptWithInstructions,
  harpiaOrchestrationSections,
  harpiaOrchestrationPrompt,
  harpiaOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Harpia device instructions", () => {
  it.each([
    ["device", "## Harpia devices"],
    ["browser", "## Harpia browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        harpiaOrchestrationPrompt({
          prompt: "Check the login screen.",
          hasHarpiaMcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? HARPIA_DEVICE_TOOL_INSTRUCTIONS
          : HARPIA_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        harpiaOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(harpiaOrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(harpiaOrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, HARPIA_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      harpiaOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasHarpiaMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), HARPIA_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasHarpiaMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = harpiaAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = harpiaAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Harpia browser"), hasBrowserTools);
      assert.equal(
        harpiaAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        harpiaAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Harpia browser",
      );
    }
    assert.include(withDevices, HARPIA_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      harpiaAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      harpiaAcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Harpia devices",
    );
    const withProxy = harpiaAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(harpiaAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("orchestration instruction budget and peer/CLI guidance", () => {
  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ] as const)(
    "keeps every harpiaOrchestrationSections entry strictly under 4,000 UTF-8 bytes (nativeSubagents=%s, themeRouting=%s)",
    (nativeSubagents, themeRouting) => {
      const sections = harpiaOrchestrationSections(nativeSubagents, { themeRouting });
      assert.isAbove(sections.length, 0);
      for (const section of sections) {
        assert.isBelow(Buffer.byteLength(section, "utf8"), 4000);
      }
    },
  );

  it("includes bilateral peer-session messaging and cross-model worker guidance", () => {
    assert.include(HARPIA_ORCHESTRATION_INSTRUCTIONS, "harpia_thread_list");
    assert.include(HARPIA_ORCHESTRATION_INSTRUCTIONS, "allProjects: true");
    assert.include(HARPIA_ORCHESTRATION_INSTRUCTIONS, "harpia_thread_send");
    assert.include(
      HARPIA_ORCHESTRATION_INSTRUCTIONS,
      "[Harpia Peer Agent Message - NOT from the human user]",
    );
    assert.include(HARPIA_ORCHESTRATION_INSTRUCTIONS, "<peer_agent_message>");
    assert.include(HARPIA_ORCHESTRATION_INSTRUCTIONS, "harpia-agent sessions list|read|send|wait");
    assert.include(HARPIA_ORCHESTRATION_INSTRUCTIONS, "harpia-agent models");
    assert.include(
      HARPIA_ORCHESTRATION_INSTRUCTIONS,
      "harpia-agent delegate --provider <driver> --model <id>",
    );
  });

  it("teaches harpia-agent before acp-mcp-call in ACP fallback instructions", () => {
    const cliIndex = HARPIA_ACP_MCP_FALLBACK_INSTRUCTIONS.indexOf("harpia-agent sessions");
    const rawFallbackIndex = HARPIA_ACP_MCP_FALLBACK_INSTRUCTIONS.indexOf("acp-mcp-call");
    assert.isAtLeast(cliIndex, 0);
    assert.isAbove(rawFallbackIndex, cliIndex);
    assert.include(HARPIA_ACP_MCP_FALLBACK_INSTRUCTIONS, "harpia-agent models");
    assert.include(HARPIA_ACP_MCP_FALLBACK_INSTRUCTIONS, "harpia-agent delegate");
    assert.include(HARPIA_ACP_MCP_FALLBACK_INSTRUCTIONS, "harpia-agent raw");

    const prompt = harpiaAcpPromptWithInstructions({
      prompt: "List active sessions.",
      state: {
        interactionMode: "default",
        hasHarpiaMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.include(prompt, HARPIA_ACP_MCP_FALLBACK_INSTRUCTIONS);
  });
});
