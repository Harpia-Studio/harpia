import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_ARTIFACT_OUTPUT_KEY,
  agentArtifactFromToolItem,
  buildAgentArtifactFromInput,
} from "./agentArtifact.ts";
import { compactDynamicToolOutput } from "./toolOutput.ts";

describe("buildAgentArtifactFromInput & agentArtifactFromToolItem", () => {
  it("extracts user-facing ArtifactMetadata on the server via buildAgentArtifactFromInput, while client agentArtifactFromToolItem rejects raw input spoofing", () => {
    const rawWriteCall = {
      id: "call-art-1",
      toolName: "write_file",
      status: "completed",
      input: {
        Path: "/workspace/brain/implementation_plan.md",
        Content: "# Plan\nDetails here",
        ArtifactMetadata: {
          UserFacing: true,
          Summary: "Implementation plan for parity",
          RequestFeedback: true,
        },
      },
    };

    // Client-side projection MUST reject unenriched input.ArtifactMetadata (prevents MCP spoofing).
    expect(agentArtifactFromToolItem(rawWriteCall)).toBeUndefined();

    // Server-side enricher explicitly invokes buildAgentArtifactFromInput after MCP/write checks.
    const artifact = buildAgentArtifactFromInput(rawWriteCall);
    expect(artifact).toEqual({
      callId: "call-art-1",
      path: "/workspace/brain/implementation_plan.md",
      fileName: "implementation_plan.md",
      summary: "Implementation plan for parity",
      requestFeedback: true,
      contentPreview: "# Plan\nDetails here",
      state: "completed",
    });
  });

  it("ignores non-user-facing or blank-summary ArtifactMetadata", () => {
    expect(
      buildAgentArtifactFromInput({
        id: "call-art-2",
        toolName: "write_file",
        status: "completed",
        input: {
          Path: "/tmp/internal.md",
          ArtifactMetadata: {
            UserFacing: false,
            Summary: "Internal note",
            RequestFeedback: false,
          },
        },
      }),
    ).toBeUndefined();

    expect(
      buildAgentArtifactFromInput({
        id: "call-art-3",
        toolName: "write_file",
        status: "completed",
        input: {
          Path: "/tmp/empty.md",
          ArtifactMetadata: {
            UserFacing: true,
            Summary: "   ",
            RequestFeedback: false,
          },
        },
      }),
    ).toBeUndefined();
  });

  it("handles running, failed, and structured __harpiaArtifact payloads", () => {
    const failed = buildAgentArtifactFromInput({
      id: "call-art-4",
      toolName: "edit_file",
      status: "failed",
      input: {
        TargetFile: "C:\\work\\walkthrough.md",
        ReplacementContent: "Updated walkthrough",
        ArtifactMetadata: {
          Summary: "Walkthrough update",
          RequestFeedback: false,
        },
      },
      output: "Permission denied",
    });

    expect(failed).toMatchObject({
      callId: "call-art-4",
      fileName: "walkthrough.md",
      state: "failed",
      errorMessage: "Permission denied",
      contentPreview: "Updated walkthrough",
    });

    const structured = {
      callId: "call-art-5",
      path: "/brain/report.md",
      fileName: "report.md",
      summary: "Audit report",
      requestFeedback: false,
      state: "completed" as const,
    };

    const compacted = compactDynamicToolOutput(
      { [AGENT_ARTIFACT_OUTPUT_KEY]: structured },
      "write_file",
    );
    expect(compacted?.[AGENT_ARTIFACT_OUTPUT_KEY]).toEqual(structured);

    const extracted = agentArtifactFromToolItem({
      id: "call-art-5",
      status: "completed",
      output: compacted,
    });
    expect(extracted).toEqual(structured);

    for (const status of ["cancelled", "canceled", "interrupted"]) {
      const cancelled = buildAgentArtifactFromInput({
        id: `call-art-${status}`,
        toolName: "write_file",
        status,
        input: {
          Path: "/brain/plan.md",
          ArtifactMetadata: {
            Summary: "Cancelled plan",
            RequestFeedback: false,
          },
        },
      });
      expect(cancelled?.state).toBe("failed");
    }

    const waiting = buildAgentArtifactFromInput({
      id: "call-art-waiting",
      toolName: "write_file",
      status: "waiting",
      input: {
        Path: "/brain/plan.md",
        ArtifactMetadata: {
          Summary: "Waiting plan",
          RequestFeedback: false,
        },
      },
    });
    expect(waiting?.state).toBe("running");
  });

  it("lets terminal fallback status and isError override stale running state in structured __harpiaArtifact", () => {
    const staleRunning = {
      callId: "call-art-stale",
      path: "/brain/plan.md",
      fileName: "plan.md",
      summary: "Implementation plan",
      requestFeedback: true,
      state: "running",
    };

    const completed = agentArtifactFromToolItem({
      id: "call-art-stale",
      status: "completed",
      output: { [AGENT_ARTIFACT_OUTPUT_KEY]: staleRunning },
    });
    expect(completed?.state).toBe("completed");

    const interrupted = agentArtifactFromToolItem({
      id: "call-art-stale",
      status: "interrupted",
      output: { [AGENT_ARTIFACT_OUTPUT_KEY]: staleRunning },
    });
    expect(interrupted?.state).toBe("failed");

    const errored = agentArtifactFromToolItem({
      id: "call-art-stale",
      status: "completed",
      output: { isError: true, error: "Disk full", [AGENT_ARTIFACT_OUTPUT_KEY]: staleRunning },
    });
    expect(errored?.state).toBe("failed");
    expect(errored?.errorMessage).toBe("Disk full");
  });
});
