import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_SWARM_OUTPUT_KEY,
  agentSwarmFromToolItem,
  compactSwarmSnapshotToBudget,
  extractSwarmScreenshotsFromText,
  parseSwarmPlanJson,
  readAgentSwarmSnapshot,
} from "./agentSwarm.ts";

describe("parseSwarmPlanJson", () => {
  it("parses valid swarm plan objects and JSON strings matching swarm_pane/SKILL.md", () => {
    const raw = {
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
    };

    const parsed = parseSwarmPlanJson(raw);
    expect(parsed).toEqual(raw);
    expect(parseSwarmPlanJson(JSON.stringify(raw))).toEqual(raw);
  });

  it("returns null for invalid JSON, non-objects, or empty plans", () => {
    expect(parseSwarmPlanJson("not json")).toBeNull();
    expect(parseSwarmPlanJson(null)).toBeNull();
    expect(parseSwarmPlanJson([])).toBeNull();
    expect(parseSwarmPlanJson({})).toBeNull();
    expect(parseSwarmPlanJson({ goal: { title: "   " }, tasks: {}, threads: [] })).toBeNull();
  });

  it("sanitizes missing optional fields and trims values", () => {
    expect(
      parseSwarmPlanJson({
        goal: { title: "  Ship feature  " },
        tasks: { " worker-1 ": "  Do thing  ", ignored: 123 },
        threads: [{ title: "  Core  ", tasks: [" worker-1 ", "", 42] }],
      }),
    ).toEqual({
      goal: { title: "Ship feature" },
      tasks: { "worker-1": "Do thing" },
      threads: [{ id: "thread-1", title: "Core", tasks: ["worker-1"] }],
    });
  });

  it("filters out prototype pollution keys from tasks", () => {
    const parsed = parseSwarmPlanJson(
      '{"tasks":{"__proto__":"evil","constructor":"evil","prototype":"evil","worker-1":"ok"}}',
    );
    expect(parsed).toEqual({
      tasks: { "worker-1": "ok" },
      threads: [],
    });
    expect(Object.prototype.hasOwnProperty.call(parsed?.tasks, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed?.tasks, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed?.tasks, "prototype")).toBe(false);
  });
});

describe("extractSwarmScreenshotsFromText", () => {
  it("extracts standalone Screenshot lines with trimmed absolute paths and captions", () => {
    const text = [
      "Updated the header spacing and verified dark mode.",
      "Screenshot: /home/jpster/.harpia/brain/cid-1/after.png | Header spacing aligned in dark mode",
      "  screenshot:   /var/tmp/light.png   |   Light theme verified  ",
      "Screenshot: relative/path.png | Ignored relative path",
      "Inline text Screenshot: /abs/ignored.png | Not standalone",
      "Screenshot: C:\\Users\\dev\\shot.png | Windows absolute path",
    ].join("\n");

    expect(extractSwarmScreenshotsFromText(text, "fixer")).toEqual([
      {
        path: "/home/jpster/.harpia/brain/cid-1/after.png",
        caption: "Header spacing aligned in dark mode",
        workerName: "fixer",
      },
      {
        path: "/var/tmp/light.png",
        caption: "Light theme verified",
        workerName: "fixer",
      },
      {
        path: "C:\\Users\\dev\\shot.png",
        caption: "Windows absolute path",
        workerName: "fixer",
      },
    ]);
  });

  it("omits workerName when not provided", () => {
    expect(extractSwarmScreenshotsFromText("Screenshot: /tmp/a.png | Clean layout")).toEqual([
      { path: "/tmp/a.png", caption: "Clean layout" },
    ]);
  });

  it("handles long non-matching screenshot lines in linear time and caps count/caption", () => {
    const pathological = `Screenshot:${" ".repeat(50_000)}no-pipe-here`;
    expect(extractSwarmScreenshotsFromText(pathological)).toEqual([]);

    const many = Array.from(
      { length: 40 },
      (_, i) => `Screenshot: /tmp/s${i}.png | ${"c".repeat(600)}`,
    ).join("\n");
    const extracted = extractSwarmScreenshotsFromText(many);
    expect(extracted).toHaveLength(30);
    expect(extracted[0]?.caption.length).toBe(512);
  });
});

describe("readAgentSwarmSnapshot", () => {
  it("normalizes ISO/epoch updatedAt, worker states, arrays, and records safely", () => {
    const iso = "2026-12-15T19:00:00.000Z";
    const snapshot = readAgentSwarmSnapshot({
      callId: "swarm-1",
      conversationId: "conv-coord",
      title: "Layout cleanup",
      goal: { title: "Fix Hub split pane layouts", line: "Audit and fix." },
      tasks: { auditor: "Audit panes" },
      threads: [{ id: "t-1", title: "Panes", tasks: ["auditor"] }],
      workers: [
        {
          name: "auditor",
          model: "claude-opus",
          state: "active",
          task: "Audit panes",
          conversationId: "c-1",
        },
        { name: "fixer", state: "paused" },
        { name: "old", state: "killed" },
        { name: "" },
      ],
      messages: [
        { sender: "auditor", channel: "#general", body: "Found 2 issues", timestamp: iso },
        { body: "   " },
      ],
      screenshots: [
        { path: "/brain/c-1/before.png", caption: "Before fix", workerName: "auditor" },
        { path: "", caption: "Missing path" },
      ],
      channels: ["#general", "#general", " #ui "],
      state: "done",
      updatedAt: iso,
    });

    expect(snapshot).toEqual({
      callId: "swarm-1",
      conversationId: "conv-coord",
      title: "Layout cleanup",
      goal: { title: "Fix Hub split pane layouts", line: "Audit and fix." },
      tasks: { auditor: "Audit panes" },
      threads: [{ id: "t-1", title: "Panes", tasks: ["auditor"] }],
      workers: [
        {
          name: "auditor",
          model: "claude-opus",
          state: "working",
          task: "Audit panes",
          conversationId: "c-1",
        },
        { name: "fixer", state: "stopped" },
        { name: "old", state: "killed" },
      ],
      messages: [{ sender: "auditor", channel: "general", body: "Found 2 issues", timestamp: iso }],
      screenshots: [
        { path: "/brain/c-1/before.png", caption: "Before fix", workerName: "auditor" },
      ],
      channels: ["general", "ui"],
      state: "completed",
      updatedAt: Date.parse(iso),
    });
  });

  it("accepts text/author aliases, captionless screenshots, #channel normalization, and idle -> completed", () => {
    const snapshot = readAgentSwarmSnapshot({
      title: "Aliases & normalization",
      messages: [
        { author: "fixer", channel: "##design", text: "Updated spacing" },
        { sender: "reviewer", channel: " #main ", body: "LGTM" },
      ],
      screenshots: [
        { path: "/brain/c-1/after.png", caption: "", author: "fixer" },
        { path: "C:\\Users\\dev\\shot.png" },
      ],
      channels: ["#main", "main", " ##design ", "design"],
      state: "idle",
    });

    expect(snapshot).toEqual({
      callId: "swarm",
      title: "Aliases & normalization",
      tasks: {},
      threads: [],
      workers: [],
      messages: [
        { sender: "fixer", channel: "design", body: "Updated spacing" },
        { sender: "reviewer", channel: "main", body: "LGTM" },
      ],
      screenshots: [
        { path: "/brain/c-1/after.png", caption: "after.png", workerName: "fixer" },
        { path: "C:\\Users\\dev\\shot.png", caption: "shot.png" },
      ],
      channels: ["main", "design"],
      state: "completed",
    });
  });

  it("accepts numeric epoch and Date updatedAt, and rejects unrelated objects", () => {
    expect(readAgentSwarmSnapshot({ unrelated: true })).toBeUndefined();
    expect(readAgentSwarmSnapshot(null)).toBeUndefined();

    const snap = readAgentSwarmSnapshot({
      title: "Numeric ts",
      updatedAt: 1_700_000_000_000,
    });
    expect(snap?.updatedAt).toBe(1_700_000_000_000);
    expect(snap?.state).toBe("running");
  });

  it("enforces caps on workers, messages, screenshots, channels, threads, and long strings", () => {
    const snap = readAgentSwarmSnapshot({
      title: "Capped swarm",
      tasks: JSON.parse('{"__proto__":"bad","constructor":"bad","prototype":"bad","w1":"ok"}'),
      workers: Array.from({ length: 80 }, (_, i) => ({
        name: `w-${i}`,
        state: "working",
        task: "t".repeat(2_000),
      })),
      messages: Array.from({ length: 70 }, (_, i) => ({
        sender: `w-${i}`,
        body: "m".repeat(5_000),
      })),
      screenshots: Array.from({ length: 40 }, (_, i) => ({
        path: `/tmp/${i}.png`,
        caption: "c".repeat(1_000),
      })),
      channels: Array.from({ length: 80 }, (_, i) => `ch-${i}`),
      threads: Array.from({ length: 40 }, (_, i) => ({
        id: `t-${i}`,
        title: `Thread ${i}`,
        tasks: ["w1", "__proto__"],
      })),
    });

    expect(snap?.tasks).toEqual({ w1: "ok" });
    expect(snap?.workers).toHaveLength(64);
    expect(snap?.workers[0]?.task?.length).toBe(1_024);
    expect(snap?.messages).toHaveLength(50);
    expect(snap?.messages[0]?.body.length).toBe(4_096);
    expect(snap?.screenshots).toHaveLength(30);
    expect(snap?.screenshots[0]?.caption.length).toBe(512);
    expect(snap?.channels).toHaveLength(64);
    expect(snap?.threads).toHaveLength(32);
    expect(snap?.threads[0]?.tasks).toEqual(["w1"]);
  });
});

describe("agentSwarmFromToolItem", () => {
  it("extracts structured __harpiaSwarm from output only and rejects input spoofing", () => {
    const swarm = {
      callId: "call-swarm-1",
      title: "Refactor UI",
      tasks: { fixer: "Update cards" },
      threads: [],
      workers: [{ name: "fixer", state: "working" as const }],
      messages: [],
      screenshots: [],
      channels: ["board"],
      state: "running" as const,
    };

    expect(
      agentSwarmFromToolItem({
        id: "item-1",
        toolName: "custom_normalized_tool",
        status: "running",
        output: {
          content: [{ type: "text", text: "status text" }],
          [AGENT_SWARM_OUTPUT_KEY]: swarm,
        },
      }),
    ).toEqual(swarm);

    expect(
      agentSwarmFromToolItem({
        id: "item-2",
        toolName: null,
        status: "completed",
        output: {
          structuredContent: {
            [AGENT_SWARM_OUTPUT_KEY]: { title: "Nested swarm" },
          },
        },
      }),
    ).toBeUndefined();

    expect(
      agentSwarmFromToolItem({
        id: "item-3",
        toolName: "swarm",
        status: "running",
        input: { [AGENT_SWARM_OUTPUT_KEY]: { title: "From input" } },
      }),
    ).toBeUndefined();

    expect(
      agentSwarmFromToolItem({
        id: "item-4",
        toolName: "swarm",
        status: "running",
        output: { ok: true },
      }),
    ).toBeUndefined();
  });

  it("progressively compacts oversized swarm snapshots to fit a byte budget", () => {
    const big = readAgentSwarmSnapshot({
      callId: "swarm-budget",
      title: "Budget swarm",
      goal: { title: "Ship cleanly" },
      tasks: { worker1: "t".repeat(900) },
      threads: [{ id: "t-1", title: "Core", tasks: ["worker1"] }],
      workers: [{ name: "worker1", state: "working", task: "t".repeat(900) }],
      messages: Array.from({ length: 20 }, (_, i) => ({
        sender: `w-${i}`,
        body: `msg-${i}-${"m".repeat(1_000)}`,
      })),
      screenshots: Array.from({ length: 10 }, (_, i) => ({
        path: `/tmp/shot-${i}.png`,
        caption: `cap-${i}-${"c".repeat(200)}`,
      })),
      channels: ["general"],
      state: "running",
    });
    expect(big).toBeDefined();

    const compacted = compactSwarmSnapshotToBudget(big!, 1_536);
    expect(new TextEncoder().encode(JSON.stringify(compacted)).byteLength).toBeLessThanOrEqual(
      1_536,
    );
    expect(compacted.callId).toBe("swarm-budget");
    expect(compacted.title).toBe("Budget swarm");
    expect(compacted.goal).toEqual({ title: "Ship cleanly" });
    expect(compacted.workers).toHaveLength(1);
    expect(compacted.channels).toEqual(["general"]);
    expect(compacted.state).toBe("running");
  });

  it("forces failed on error/cancelled/interrupted while preserving running on completed swarm tool items", () => {
    const runningSwarm = {
      callId: "swarm-live",
      title: "Active swarm",
      state: "running",
      workers: [{ name: "fixer", state: "working" }],
    };

    const stillRunning = agentSwarmFromToolItem({
      id: "swarm-live",
      toolName: "swarm",
      status: "completed",
      output: { [AGENT_SWARM_OUTPUT_KEY]: runningSwarm },
    });
    expect(stillRunning?.state).toBe("running");

    for (const status of ["failed", "cancelled", "canceled", "interrupted"]) {
      const failed = agentSwarmFromToolItem({
        id: "swarm-live",
        toolName: "swarm",
        status,
        output: { [AGENT_SWARM_OUTPUT_KEY]: runningSwarm },
      });
      expect(failed?.state).toBe("failed");
    }

    const errorOutput = agentSwarmFromToolItem({
      id: "swarm-live",
      toolName: "swarm",
      status: "completed",
      output: { isError: true, [AGENT_SWARM_OUTPUT_KEY]: runningSwarm },
    });
    expect(errorOutput?.state).toBe("failed");
  });
});
