import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolPresentation,
  unwrapT3McpToolCall,
} from "./harpiaMcpToolPresentation.ts";

const BARE_AMBIGUOUS = new Set(["tool_search", "tool_call"]);

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const bare = resolveT3McpToolPresentation(tool);
      const expected = BARE_AMBIGUOUS.has(tool)
        ? resolveT3McpToolPresentation(`mcp__harpia__${tool}`)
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
        "mcp__t3-code__",
        "Harpia.",
        "harpia.",
        "harpia-direct.",
        "harpia/",
        "harpia:",
        "mcp_harpia_",
        "Harpia ",
        "harpia · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(expected);
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("unwraps deferred-proxy tool_call invocations including JSON-stringified arguments", () => {
    expect(
      resolveT3McpToolPresentation("harpia.tool_call", {
        name: "html_render",
        arguments: '{"title":"Chart"}',
      }),
    ).toEqual(resolveT3McpToolPresentation("html_render"));
    expect(
      resolveT3McpSummaryAction("mcp__harpia__tool_call", {
        name: "schedule_task",
        arguments: '{"scheduledTaskId":"task-1"}',
      }),
    ).toBe("schedule-update");
    expect(
      unwrapT3McpToolCall("harpia.tool_call", {
        name: "harpia_thread_read",
        arguments: '{"threadId":"t-1"}',
      }),
    ).toEqual({ toolName: "harpia_thread_read", input: { threadId: "t-1" } });
    expect(
      resolveT3McpToolPresentation("harpia.tool_call", {
        name: "ext:context7/query-docs",
        arguments: '{"query":"effect"}',
      }),
    ).toEqual({ displayName: "context7 / query-docs", logo: "harpia" });
    expect(
      resolveT3McpToolPresentation("harpia.tool_call", {
        name: "ext:my__app/search__docs",
        arguments: '{"query":"effect"}',
      }),
    ).toEqual({ displayName: "my__app / search__docs", logo: "harpia" });
    expect(
      resolveT3McpSummaryAction("mcp__harpia__tool_call", {
        name: "ext:context7/query-docs",
        arguments: "{}",
      }),
    ).toBe("external-tool");
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__harpia__harpia_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("harpia_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("harpia_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("harpia_thread_configure", {})).toBe("thread-configuration");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
