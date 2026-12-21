import { suggestMcpServerName, type AgentMcpServer, type McpServerConfig } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyMcpServerGroup,
  detectBuiltinMcpOverlap,
  isAgentMcpServerInHarpia,
  mcpServerNote,
} from "./toolsSettings.logic";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (name: string): AgentMcpServer => ({
  name,
  transport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInHarpia", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["harpia", new Set(["harpia-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInHarpia(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInHarpia(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });
});

describe("detectBuiltinMcpOverlap", () => {
  it("detects Linear by name, Linear MCP URL, or stdio package", () => {
    expect(
      detectBuiltinMcpOverlap("linear", {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: [],
      }),
    ).toEqual({ id: "linear", to: "/settings/source-control", hash: "issue-trackers" });
    expect(
      detectBuiltinMcpOverlap("work-tracker", {
        type: "http",
        url: "https://mcp.linear.app/sse",
        headers: [],
      }),
    ).toEqual({ id: "linear", to: "/settings/source-control", hash: "issue-trackers" });
    expect(
      detectBuiltinMcpOverlap("my-tasks", {
        type: "stdio",
        command: "npx",
        args: ["-y", "mcp-linear"],
        env: [],
      }),
    ).toEqual({ id: "linear", to: "/settings/source-control", hash: "issue-trackers" });
    expect(detectBuiltinMcpOverlap("custom", undefined, "https://mcp.linear.app/mcp")).toEqual({
      id: "linear",
      to: "/settings/source-control",
      hash: "issue-trackers",
    });
    expect(detectBuiltinMcpOverlap("linear-2", undefined)).toEqual({
      id: "linear",
      to: "/settings/source-control",
      hash: "issue-trackers",
    });
  });

  it("detects GitHub MCP servers without false positives on unrelated servers", () => {
    expect(
      detectBuiltinMcpOverlap("github", {
        type: "http",
        url: "https://api.githubcopilot.com/mcp/",
        headers: [],
      }),
    ).toEqual({ id: "github", to: "/settings/source-control" });
    expect(detectBuiltinMcpOverlap("github-mcp-server", undefined)).toEqual({
      id: "github",
      to: "/settings/source-control",
    });
    expect(
      detectBuiltinMcpOverlap("gh-remote", {
        type: "stdio",
        command: "npx",
        args: ["-y", "mcp-remote", "https://api.githubcopilot.com/mcp/"],
        env: [],
      }),
    ).toEqual({ id: "github", to: "/settings/source-control" });
    expect(
      detectBuiltinMcpOverlap("other-copilot", {
        type: "http",
        url: "https://api.githubcopilot.com/chat?next=/mcp",
        headers: [],
      }),
    ).toBeNull();
    expect(
      detectBuiltinMcpOverlap("gh", {
        type: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: [],
      }),
    ).toEqual({ id: "github", to: "/settings/source-control" });
    expect(
      detectBuiltinMcpOverlap("context7", {
        type: "http",
        url: "https://mcp.context7.com/mcp",
        headers: [],
      }),
    ).toBeNull();
    expect(
      detectBuiltinMcpOverlap("apify", {
        type: "http",
        url: "https://mcp.apify.com/",
        headers: [],
      }),
    ).toBeNull();
    expect(
      detectBuiltinMcpOverlap("linear-regression", {
        type: "stdio",
        command: "python",
        args: ["stats.py"],
        env: [],
      }),
    ).toBeNull();
    expect(
      detectBuiltinMcpOverlap("gmail", {
        type: "http",
        url: "https://gmail.mcp.claude.com/mcp",
        headers: [],
      }),
    ).toEqual({ id: "email" });
  });
});

describe("optional-sign-in MCP server classification", () => {
  it("groups optional-sign-in servers under other with a ready optional-sign-in note", () => {
    const context7 = {
      name: "context7",
      summary: "https://mcp.context7.com/mcp",
      signIn: "optional-sign-in" as const,
    };
    expect(classifyMcpServerGroup(context7)).toBe("other");
    expect(mcpServerNote(context7, undefined)).toEqual({
      kind: "optional-sign-in",
      tone: "ready",
    });
  });
});
