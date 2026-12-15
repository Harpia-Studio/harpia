import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_WORKFLOW_OUTPUT_KEY,
  agentWorkflowFromToolItem,
  compactWorkflowSnapshotToBudget,
  detectWorkflowLogTerminalState,
  extractDeclaredWorkflowPhasesFromScript,
  isAgentWorkflowToolName,
  parseWorkflowLogText,
  readAgentWorkflowSnapshot,
} from "./agentWorkflow.ts";
import { compactDynamicToolOutput } from "./toolOutput.ts";

describe("extractDeclaredWorkflowPhasesFromScript", () => {
  it("extracts positional, keyword, multiline, prefixed, and escaped phase names while ignoring comments and templates", () => {
    const script = `
# phase("Commented Out")
my_phase("Not A Phase")
phase(
    name="Phase 1: Init"
)
phase(title=f'Phase 2: Parallel')
phase(label=r"Phase 3: \\"Quoted\\"")
phase(f"Stage {i}")
phase("Phase 1: Init")
`;
    expect(extractDeclaredWorkflowPhasesFromScript(script)).toEqual([
      "Phase 1: Init",
      "Phase 2: Parallel",
      'Phase 3: "Quoted"',
    ]);
  });
});

describe("detectWorkflowLogTerminalState", () => {
  it("detects completed, failed, and non-terminal logs", () => {
    expect(detectWorkflowLogTerminalState("- [phase] Step 1\n- working\n")).toBeNull();
    expect(detectWorkflowLogTerminalState("- [phase] Step 1\nOutput:\nVeredito final.\n")).toBe(
      "completed",
    );
    expect(detectWorkflowLogTerminalState('Workflow "Unified Plan" completed.\n')).toBe(
      "completed",
    );
    expect(
      detectWorkflowLogTerminalState(
        "- [agent:research] Audit: failed (cid-1): timeout\nTraceback (most recent call last):\nWorkflowError: agent failed\n",
      ),
    ).toBe("failed");
    expect(
      detectWorkflowLogTerminalState(
        [
          'Workflow "Analyze Crash" completed.',
          "Logs:",
          "- [phase] Inspect",
          "Output:",
          "Traceback (most recent call last):",
          "WorkflowError: simulated inside stdout",
        ].join("\n"),
      ),
    ).toBe("completed");
  });
});

describe("parseWorkflowLogText", () => {
  it("tracks running phases, pending declared phases, and agent updates in place", () => {
    const declared = ["Investigate", "Plan", "Review"];
    const midLog = [
      "- [phase] Investigate",
      "- starting 2 investigators",
      '- [agent:self] Worker A: done (uuid-1): "ok"',
      "- [agent:self] Worker B: running",
    ].join("\n");

    const parsed = parseWorkflowLogText(midLog, "running", declared);
    expect(parsed.currentPhase).toBe("Investigate");
    expect(parsed.phases.map((p) => [p.name, p.status])).toEqual([
      ["Investigate", "running"],
      ["Plan", "pending"],
      ["Review", "pending"],
    ]);
    expect(parsed.agents).toHaveLength(2);
    expect(parsed.agents[0]).toMatchObject({
      id: "uuid-1",
      role: "Worker A",
      state: "done",
      conversationId: "uuid-1",
      result: '"ok"',
      phase: "Investigate",
    });
    expect(parsed.agents[1]).toMatchObject({
      role: "Worker B",
      state: "working",
      phase: "Investigate",
    });
  });

  it("settles phases and captures Output block on completion", () => {
    const log = [
      "Duration: 12s",
      'Workflow "Unified Plan" completed.',
      "Logs:",
      "- [phase] Etapa 1: Descoberta",
      '- [agent:self] Analisar ["README.md"]: done (67ebab76): "Resumo"',
      "- [phase] Etapa 2: Síntese",
      "- finalizando",
      "Output:",
      "Veredito final revisado.",
    ].join("\n");

    const parsed = parseWorkflowLogText(log, "completed");
    expect(parsed.phases.map((p) => [p.name, p.status])).toEqual([
      ["Etapa 1: Descoberta", "done"],
      ["Etapa 2: Síntese", "done"],
    ]);
    expect(parsed.agents[0]?.role).toBe('Analisar ["README.md"]');
    expect(parsed.output).toBe("Veredito final revisado.");
  });

  it("updates an id-less agent in place when a later line supplies conversationId", () => {
    const log = [
      "- [phase] Investigate",
      "- [agent:self] Worker B: running",
      '- [agent:self] Worker B: done (cid-b): "ok"',
    ].join("\n");

    const parsed = parseWorkflowLogText(log, "running");
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0]).toMatchObject({
      id: "cid-b",
      role: "Worker B",
      state: "done",
      conversationId: "cid-b",
      result: '"ok"',
    });
    expect(parsed.phases[0]?.agents).toEqual(parsed.agents);
  });
});

describe("isAgentWorkflowToolName & agentWorkflowFromToolItem", () => {
  it("matches run_workflow variants", () => {
    expect(isAgentWorkflowToolName("run_workflow")).toBe(true);
    expect(isAgentWorkflowToolName("RUN_WORKFLOW")).toBe(true);
    expect(isAgentWorkflowToolName("antigravity:run_workflow")).toBe(true);
    expect(isAgentWorkflowToolName("Run run_workflow")).toBe(true);
    expect(isAgentWorkflowToolName("Running run_workflow")).toBe(true);
    expect(isAgentWorkflowToolName("Run workflow")).toBe(true);
    expect(isAgentWorkflowToolName("Workflow: Audit repo")).toBe(true);
    expect(isAgentWorkflowToolName("workflow: plan")).toBe(true);
    expect(isAgentWorkflowToolName("write_file")).toBe(false);
  });

  it("renders live running workflows with declared phases and logPath from fallback output", () => {
    const snap = agentWorkflowFromToolItem({
      id: "call-1",
      toolName: "run_workflow",
      status: "in_progress",
      input: {
        Description: "Audit repo",
        Script: 'phase("Scan")\nphase("Report")',
      },
      output: [
        {
          type: "text",
          text: "Task logs are available at: file:///tmp/task-5.log\n- [phase] Scan\n- [agent:research] Scanner: working (cid-1)",
        },
      ],
    });
    expect(snap).toBeDefined();
    expect(snap?.state).toBe("running");
    expect(snap?.description).toBe("Audit repo");
    expect(snap?.logPath).toBe("/tmp/task-5.log");
    expect(snap?.phases.map((p) => [p.name, p.status])).toEqual([
      ["Scan", "running"],
      ["Report", "pending"],
    ]);
  });

  it("prefers structured __harpiaWorkflow snapshot and preserves it through compactDynamicToolOutput", () => {
    const structured = {
      callId: "call-2",
      description: "Structured WF",
      state: "completed" as const,
      currentPhase: "Done",
      phases: [{ name: "Done", status: "done" as const, logs: ["ok"], agents: [] }],
      agents: [],
      logs: ["ok"],
      output: "ALL_OK",
    };

    const compacted = compactDynamicToolOutput(
      { [AGENT_WORKFLOW_OUTPUT_KEY]: structured },
      "run_workflow",
    );
    expect(compacted?.[AGENT_WORKFLOW_OUTPUT_KEY]).toEqual(structured);

    const extracted = agentWorkflowFromToolItem({
      id: "call-2",
      toolName: "run_workflow",
      status: "completed",
      output: compacted,
    });
    expect(extracted).toEqual(structured);
  });

  it("extracts structured snapshots and fallback logs for normalized titles like 'Workflow: Audit repo'", () => {
    const structured = {
      callId: "call-3",
      description: "Audit repo",
      state: "running" as const,
      phases: [{ name: "Scan", status: "running" as const, logs: [], agents: [] }],
      agents: [],
      logs: [],
    };

    const fromWorkflowTitle = agentWorkflowFromToolItem({
      id: "call-3",
      toolName: "Workflow: Audit repo",
      status: "in_progress",
      output: { [AGENT_WORKFLOW_OUTPUT_KEY]: structured },
    });
    expect(fromWorkflowTitle).toEqual(structured);

    // Even an arbitrary normalized title returns a structured __harpiaWorkflow snapshot.
    const fromArbitraryTitle = agentWorkflowFromToolItem({
      id: "call-3",
      toolName: "Custom normalized title",
      status: "in_progress",
      output: { [AGENT_WORKFLOW_OUTPUT_KEY]: structured },
    });
    expect(fromArbitraryTitle).toEqual(structured);

    // Fallback text parsing works for normalized "Workflow: ..." titles.
    const fromFallback = agentWorkflowFromToolItem({
      id: "call-4",
      toolName: "Workflow: Audit repo",
      status: "in_progress",
      input: {
        Description: "Audit repo",
        Script: 'phase("Scan")\nphase("Summarize")',
      },
      output: "- [phase] Scan\n- scanning files",
    });
    expect(fromFallback).toMatchObject({
      callId: "call-4",
      description: "Audit repo",
      state: "running",
      currentPhase: "Scan",
      phases: [
        { name: "Scan", status: "running", logs: ["scanning files"], agents: [] },
        { name: "Summarize", status: "pending", logs: [], agents: [] },
      ],
    });
  });

  it("parses ISO string startedAt and settledAt into epoch ms in structured snapshots", () => {
    const startedIso = "2026-12-15T18:00:00.000Z";
    const settledIso = "2026-12-15T18:01:30.500Z";

    const extracted = agentWorkflowFromToolItem({
      id: "call-5",
      toolName: "Workflow: Timed run",
      status: "completed",
      output: {
        [AGENT_WORKFLOW_OUTPUT_KEY]: {
          callId: "call-5",
          description: "Timed run",
          state: "completed",
          startedAt: startedIso,
          settledAt: settledIso,
          phases: [],
          agents: [],
          logs: [],
        },
      },
    });

    expect(extracted?.startedAt).toBe(Date.parse(startedIso));
    expect(extracted?.settledAt).toBe(Date.parse(settledIso));
  });

  it("ignores __harpiaWorkflow spoofed in tool input", () => {
    expect(
      agentWorkflowFromToolItem({
        id: "call-spoof",
        toolName: "read_file",
        status: "completed",
        input: {
          [AGENT_WORKFLOW_OUTPUT_KEY]: {
            callId: "spoofed",
            description: "Spoofed workflow",
            state: "completed",
            phases: [],
            agents: [],
            logs: [],
          },
        },
        output: { ok: true },
      }),
    ).toBeUndefined();
  });

  it("caps phases, agents, logs, and tail output in parseWorkflowLogText and readAgentWorkflowSnapshot", () => {
    const logLines: Array<string> = [];
    for (let i = 0; i < 80; i++) {
      logLines.push(`- [phase] Phase ${i}`);
    }
    logLines.push("- [phase] Phase 0");
    for (let i = 0; i < 250; i++) {
      logLines.push(`- [agent:self] Agent ${i}: done (cid-${i}): ok`);
    }
    for (let i = 0; i < 250; i++) {
      logLines.push(`- log line ${i}`);
    }
    logLines.push("Output:");
    logLines.push(`${"A".repeat(10_000)}${"B".repeat(10_000)}`);

    const parsed = parseWorkflowLogText(logLines.join("\n"), "completed");
    expect(parsed.phases).toHaveLength(64);
    expect(parsed.agents).toHaveLength(200);
    expect(parsed.phases[0]?.agents).toHaveLength(200);
    expect(parsed.logs).toHaveLength(200);
    expect(parsed.output?.length).toBe(16_384);
    expect(parsed.output?.endsWith("B".repeat(10_000))).toBe(true);

    const coerced = readAgentWorkflowSnapshot({
      callId: "wf-cap",
      description: "Capped",
      phases: Array.from({ length: 80 }, (_, i) => ({
        name: `P${i}`,
        status: "done",
        logs: Array.from({ length: 250 }, (__, j) => `l-${j}`),
        agents: Array.from({ length: 250 }, (__, j) => ({ id: `a-${j}`, role: `R${j}` })),
      })),
      agents: Array.from({ length: 250 }, (_, i) => ({ id: `a-${i}`, role: `R${i}` })),
      logs: Array.from({ length: 250 }, (_, i) => `log-${i}`),
      output: `${"X".repeat(10_000)}${"Y".repeat(10_000)}`,
    });
    expect(coerced?.phases).toHaveLength(64);
    expect(coerced?.phases[0]?.logs).toHaveLength(200);
    expect(coerced?.phases[0]?.agents).toHaveLength(200);
    expect(coerced?.agents).toHaveLength(200);
    expect(coerced?.logs).toHaveLength(200);
    expect(coerced?.output?.length).toBe(16_384);
    expect(coerced?.output?.endsWith("Y".repeat(10_000))).toBe(true);
  });

  it("progressively compacts oversized workflow snapshots to fit a byte budget", () => {
    const big = readAgentWorkflowSnapshot({
      callId: "wf-budget",
      description: "Budget test",
      state: "completed",
      phases: [
        {
          name: "Phase 1",
          status: "done",
          logs: Array.from({ length: 100 }, (_, i) => `phase-log-${i}-${"p".repeat(300)}`),
          agents: [
            {
              id: "a-1",
              role: "Investigator",
              agentType: "research",
              state: "done",
              result: "r".repeat(900),
            },
          ],
        },
      ],
      agents: [
        {
          id: "a-1",
          role: "Investigator",
          agentType: "research",
          state: "done",
          result: "r".repeat(900),
        },
      ],
      logs: Array.from({ length: 100 }, (_, i) => `top-log-${i}-${"l".repeat(300)}`),
      output: `${"A".repeat(4_000)}TAIL_MARKER`,
    });
    expect(big).toBeDefined();

    const compacted = compactWorkflowSnapshotToBudget(big!, 2_048);
    expect(new TextEncoder().encode(JSON.stringify(compacted)).byteLength).toBeLessThanOrEqual(
      2_048,
    );
    expect(compacted.callId).toBe("wf-budget");
    expect(compacted.description).toBe("Budget test");
    expect(compacted.state).toBe("completed");
    expect(compacted.phases).toHaveLength(1);
    expect(compacted.agents).toHaveLength(1);
    if (compacted.output !== undefined) {
      expect(compacted.output.endsWith("TAIL_MARKER")).toBe(true);
    }
  });

  it("enforces failed/cancelled/interrupted and completed terminal precedence on structured workflow snapshots", () => {
    const runningRaw = {
      callId: "wf-term",
      description: "Terminal precedence",
      state: "running",
      phases: [
        { name: "Done", status: "done", logs: [], agents: [] },
        { name: "Active", status: "running", logs: [], agents: [] },
        { name: "Later", status: "pending", logs: [], agents: [] },
      ],
      agents: [],
      logs: [],
    };

    for (const status of ["failed", "cancelled", "canceled", "interrupted"]) {
      const failed = agentWorkflowFromToolItem({
        id: "wf-term",
        toolName: "run_workflow",
        status,
        output: { [AGENT_WORKFLOW_OUTPUT_KEY]: runningRaw },
      });
      expect(failed?.state).toBe("failed");
      expect(failed?.phases.map((p) => [p.name, p.status])).toEqual([
        ["Done", "done"],
        ["Active", "failed"],
        ["Later", "pending"],
      ]);
    }

    const fromErrorOutput = agentWorkflowFromToolItem({
      id: "wf-term",
      toolName: "run_workflow",
      status: "completed",
      output: { isError: true, [AGENT_WORKFLOW_OUTPUT_KEY]: runningRaw },
    });
    expect(fromErrorOutput?.state).toBe("failed");
    expect(fromErrorOutput?.phases[1]?.status).toBe("failed");

    // Background run_workflow tool calls settle with status="completed" while __harpiaWorkflow streams live.
    const backgroundRunning = agentWorkflowFromToolItem({
      id: "wf-term",
      toolName: "run_workflow",
      status: "completed",
      output: { [AGENT_WORKFLOW_OUTPUT_KEY]: runningRaw },
    });
    expect(backgroundRunning?.state).toBe("running");
    expect(backgroundRunning?.phases.map((p) => [p.name, p.status])).toEqual([
      ["Done", "done"],
      ["Active", "running"],
      ["Later", "pending"],
    ]);

    // When raw.state is omitted, fallback item status="completed" still settles the snapshot.
    const { state: _omittedState, ...statelessRaw } = runningRaw;
    const settledFromFallback = agentWorkflowFromToolItem({
      id: "wf-term",
      toolName: "run_workflow",
      status: "completed",
      output: { [AGENT_WORKFLOW_OUTPUT_KEY]: statelessRaw },
    });
    expect(settledFromFallback?.state).toBe("completed");
    expect(settledFromFallback?.phases.map((p) => [p.name, p.status])).toEqual([
      ["Done", "done"],
      ["Active", "done"],
      ["Later", "pending"],
    ]);
  });
});
