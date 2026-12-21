import type { AgentFeedbackMode } from "@harpia/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@harpia/provider-core/server/runtimeInstructions";

import {
  HARPIA_BROWSER_TOOL_INSTRUCTIONS,
  HARPIA_CODEGRAPH_TOOL_INSTRUCTIONS,
  HARPIA_DEVICE_TOOL_INSTRUCTIONS,
  harpiaOrchestrationSections,
} from "@harpia/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface HarpiaToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly codeGraph?: boolean | undefined;
  readonly nativeSubagents?: boolean;
}

const normalizeAvailability = (
  availability: boolean | HarpiaToolAvailability,
): HarpiaToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: HarpiaToolAvailability): string =>
  [
    tools.browser ? HARPIA_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? HARPIA_DEVICE_TOOL_INSTRUCTIONS : "",
    tools.codeGraph ? HARPIA_CODEGRAPH_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | HarpiaToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      harpiaOrchestrationSections(availability.nativeSubagents, { themeRouting: true }).map(
        (section, index) => [
          `harpia_orchestration_${String(index + 1).padStart(2, "0")}`,
          { kind: "application" as const, value: section },
        ],
      ),
    ),
    harpia_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { harpia_tools: { kind: "application", value: tools } } : {}),
  };
}
