import { describe, expect, it } from "vite-plus/test";

import {
  HARPIA_MCP_TOOL_NAMES,
  resolveHarpiaMcpSummaryAction,
  resolveHarpiaMcpToolPresentation,
  unwrapHarpiaMcpToolCall,
} from "./harpiaMcpToolPresentation.ts";

const BARE_AMBIGUOUS = new Set(["tool_search", "tool_call"]);

describe("resolveHarpiaMcpToolPresentation", () => {
  it("recognizes every Harpia tool across provider prefixes and completion suffixes", () => {
    for (const tool of HARPIA_MCP_TOOL_NAMES) {
      const bare = resolveHarpiaMcpToolPresentation(tool);
      const expected = BARE_AMBIGUOUS.has(tool)
        ? resolveHarpiaMcpToolPresentation(`mcp__harpia__${tool}`)
        : bare;
      expect(expected, tool).not.toBeNull();
      if (BARE_AMBIGUOUS.has(tool)) {
        // Bare `tool_search`/`tool_call` must not hijack non-Harpia built-ins like Pi's `tool_search`.
        expect(bare, tool).toBeNull();
      }
      for (const prefix of [
        "mcp__harpia__",
        "mcp__harpia-direct__",
        "mcp__harpia_direct__",
        "mcp__harpia__",
        "Harpia.",
        "harpia.",
        "harpia-direct.",
        "harpia/",
        "harpia:",
        "mcp_harpia_",
        "Harpia ",
        "harpia · ",
      ]) {
        expect(resolveHarpiaMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          expected,
        );
      }
      expect(resolveHarpiaMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("unwraps deferred-proxy tool_call invocations including JSON-stringified arguments", () => {
    expect(
      resolveHarpiaMcpToolPresentation("harpia.tool_call", {
        name: "html_render",
        arguments: '{"title":"Chart"}',
      }),
    ).toEqual(resolveHarpiaMcpToolPresentation("html_render"));
    expect(
      resolveHarpiaMcpSummaryAction("mcp__harpia__tool_call", {
        name: "schedule_task",
        arguments: '{"scheduledTaskId":"task-1"}',
      }),
    ).toBe("schedule-update");
    expect(
      unwrapHarpiaMcpToolCall("harpia.tool_call", {
        name: "harpia_thread_read",
        arguments: '{"threadId":"t-1"}',
      }),
    ).toEqual({ toolName: "harpia_thread_read", input: { threadId: "t-1" } });
    expect(
      resolveHarpiaMcpToolPresentation("harpia.tool_call", {
        name: "ext:context7/query-docs",
        arguments: '{"query":"effect"}',
      }),
    ).toEqual({ displayName: "context7 / query-docs", logo: "harpia" });
    expect(
      resolveHarpiaMcpToolPresentation("harpia.tool_call", {
        name: "ext:my__app/search__docs",
        arguments: '{"query":"effect"}',
      }),
    ).toEqual({ displayName: "my__app / search__docs", logo: "harpia" });
    expect(
      resolveHarpiaMcpSummaryAction("mcp__harpia__tool_call", {
        name: "ext:context7/query-docs",
        arguments: "{}",
      }),
    ).toBe("external-tool");
  });
});

describe("resolveHarpiaMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveHarpiaMcpSummaryAction("mcp__harpia__harpia_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveHarpiaMcpSummaryAction("harpia_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveHarpiaMcpSummaryAction("harpia_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveHarpiaMcpSummaryAction("harpia_thread_configure", {})).toBe(
      "thread-configuration",
    );
    expect(resolveHarpiaMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveHarpiaMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
