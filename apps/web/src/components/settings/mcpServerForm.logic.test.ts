import type { McpServerConfig } from "@harpia/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { configOf, draftOf, draftProblem, parseMcpJsonImport } from "./mcpServerForm.logic";

const saved: McpServerConfig = {
  enabled: false,
  transport: {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    oauth: { clientId: "harpia" },
  },
};

describe("MCP server form", () => {
  it("keeps a saved secret, moves it on a rename, and keeps what the form doesn't edit", () => {
    const draft = draftOf("tracker", saved.transport);
    expect(configOf(draft, saved)).toEqual(saved);

    const renamed = {
      ...draft,
      variables: draft.variables.map((variable) => ({ ...variable, name: "X-Api-Key" })),
    };
    expect(configOf(renamed, saved).transport).toMatchObject({
      headers: [
        {
          name: "X-Api-Key",
          valueRedacted: true,
          storedAs: { server: "tracker", variable: "Authorization" },
        },
      ],
    });
  });

  it("keeps arguments exactly unless they're edited", () => {
    const args = ["--label", "", "two\nlines"];
    const draft = draftOf("notes", { type: "stdio", command: "notes-mcp", args, env: [] });
    expect(configOf(draft).transport).toMatchObject({ args });
    expect(configOf({ ...draft, args: "--label\nnew" }).transport).toMatchObject({
      args: ["--label", "new"],
    });
  });

  it("saves a registered OAuth client, keeping its saved secret", () => {
    const withClient: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        headers: [],
        oauth: {
          clientId: "1234.apps.googleusercontent.com",
          clientSecret: { value: "", sensitive: true, valueRedacted: true },
        },
      },
    };
    expect(configOf(draftOf("gmail", withClient.transport), withClient)).toEqual(withClient);
    const cleared = draftOf("gmail", withClient.transport);
    expect(
      configOf({ ...cleared, oauth: { ...cleared.oauth, manual: false } }).transport,
    ).not.toHaveProperty("oauth");
  });

  it("asks for a value an import left behind", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "https://tracker.example/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true }],
    });
    expect(draftProblem(draft, new Set())).toMatchObject({ field: "variable", reason: "value" });
  });

  it("accepts a URL that comes from an environment variable", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "${MCP_URL:-https://tracker.example/mcp}",
      headers: [],
    });
    expect(draftProblem(draft, new Set())).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.${MCP_DOMAIN}:${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.1${MCP_DOMAIN}:8${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "tracker.example/mcp?token=${MCP_TOKEN}" }, new Set()),
    ).toMatchObject({ field: "url", reason: "invalid" });
  });

  it("validates URLs in browsers without URL.canParse", () => {
    const canParse = vi.spyOn(URL, "canParse").mockImplementation(() => {
      throw new TypeError("URL.canParse is not a function");
    });
    try {
      const draft = draftOf("tracker", saved.transport);
      expect(draftProblem(draft, new Set())).toBeUndefined();
      expect(
        draftProblem(
          { ...draft, oauth: { ...draft.oauth, manual: true, issuer: "ftp://issuer.example" } },
          new Set(),
        ),
      ).toMatchObject({ field: "issuer", reason: "invalid" });
    } finally {
      canParse.mockRestore();
    }
  });

  it("parses mcpServers, mcp, single server, and bare map JSON with secret detection and name normalization", () => {
    const wrapped = parseMcpJsonImport(
      JSON.stringify({
        mcpServers: {
          "My GitHub": {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: {
              GITHUB_TOKEN: "ghp_secret",
              API_KEY: "${MY_KEY}",
              LOG_LEVEL: "info",
            },
          },
        },
      }),
      new Set(["my-github"]),
    );
    expect(wrapped.ok).toBe(true);
    if (wrapped.ok) {
      expect(wrapped.servers).toHaveLength(1);
      expect(wrapped.servers[0]?.name).toBe("my-github-2");
      expect(wrapped.servers[0]?.config).toEqual({
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: [
            { name: "GITHUB_TOKEN", value: "ghp_secret", sensitive: true },
            { name: "API_KEY", value: "${MY_KEY}", sensitive: false },
            { name: "LOG_LEVEL", value: "info", sensitive: true },
          ],
        },
      });
    }

    const mcpWrapped = parseMcpJsonImport(
      JSON.stringify({
        mcp: {
          linear: {
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: "Bearer tok" },
          },
        },
      }),
      new Set(),
    );
    expect(mcpWrapped.ok).toBe(true);
    if (mcpWrapped.ok) {
      expect(mcpWrapped.servers[0]?.name).toBe("linear");
      expect(mcpWrapped.servers[0]?.config.transport).toEqual({
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: [{ name: "Authorization", value: "Bearer tok", sensitive: true }],
      });
    }

    const single = parseMcpJsonImport(
      JSON.stringify({ command: "uvx", args: ["mcp-server-git"] }),
      new Set(),
    );
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.servers[0]?.name).toBe("uvx");
    }

    const bareMap = parseMcpJsonImport(
      JSON.stringify({ docs: { url: "https://docs.example/mcp" } }),
      new Set(),
    );
    expect(bareMap.ok).toBe(true);
    if (bareMap.ok) {
      expect(bareMap.servers[0]?.name).toBe("docs");
    }
  });

  it("parses JSONC comments and trailing commas, protects fallback secrets and non-env-ref values, and handles serverUrl/httpUrl, typed args, and whitespace commands", () => {
    const jsonc = `{
      // VS Code / Cursor style MCP config
      "mcpServers": {
        "postgres": {
          "command": "npx -y \\"@org/mcp-postgres\\" '--readonly'",
          "env": {
            "DATABASE_URL": "postgres://user:pass@localhost/db",
            "API_KEY": "\${API_KEY:-sk-live-secret}",
            "PURE_REF": "\${env:SAFE_TOKEN}",
          },
        },
        /* Remote endpoints using serverUrl / httpUrl */
        "remote-a": {
          "serverUrl": "https://api.example.com/mcp",
        },
        "remote-b": {
          "httpUrl": "https://http.example.com/mcp",
        },
        "typed-args": {
          "command": "node",
          "args": ["server.js", "--port", 8080, "--verbose", true, null],
        },
      },
    }`;
    const result = parseMcpJsonImport(jsonc, new Set());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.servers).toHaveLength(4);
      expect(result.servers[0]?.config.transport).toEqual({
        type: "stdio",
        command: "npx",
        args: ["-y", "@org/mcp-postgres", "--readonly"],
        env: [
          { name: "DATABASE_URL", value: "postgres://user:pass@localhost/db", sensitive: true },
          { name: "API_KEY", value: "${API_KEY:-sk-live-secret}", sensitive: true },
          { name: "PURE_REF", value: "${env:SAFE_TOKEN}", sensitive: false },
        ],
      });
      expect(result.servers[1]?.config.transport).toEqual({
        type: "http",
        url: "https://api.example.com/mcp",
        headers: [],
      });
      expect(result.servers[2]?.config.transport).toEqual({
        type: "http",
        url: "https://http.example.com/mcp",
        headers: [],
      });
      expect(result.servers[3]?.config.transport).toEqual({
        type: "stdio",
        command: "node",
        args: ["server.js", "--port", "8080", "--verbose", "true"],
        env: [],
      });
    }

    const singleServerUrl = parseMcpJsonImport(
      JSON.stringify({ serverUrl: "https://custom.example.com/mcp" }),
      new Set(),
    );
    expect(singleServerUrl.ok).toBe(true);
    if (singleServerUrl.ok) {
      expect(singleServerUrl.servers[0]?.name).toBe("custom");
    }

    const singleWhitespaceCommand = parseMcpJsonImport(
      JSON.stringify({ command: "npx -y @org/mcp" }),
      new Set(),
    );
    expect(singleWhitespaceCommand.ok).toBe(true);
    if (singleWhitespaceCommand.ok) {
      expect(singleWhitespaceCommand.servers[0]?.name).toBe("npx");
      expect(singleWhitespaceCommand.servers[0]?.config.transport).toEqual({
        type: "stdio",
        command: "npx",
        args: ["-y", "@org/mcp"],
        env: [],
      });
    }
  });

  it("rejects SSE transport entries declared via type or transport", () => {
    const byType = parseMcpJsonImport(
      JSON.stringify({
        mcpServers: {
          legacy: { type: " sse ", url: "https://legacy.example/sse" },
        },
      }),
      new Set(),
    );
    expect(byType).toEqual({
      ok: false,
      error: { kind: "invalid-server", name: "legacy", reason: "unsupported-sse" },
    });

    const byTransport = parseMcpJsonImport(
      JSON.stringify({
        mcpServers: {
          stream: { transport: "SSE", url: "https://stream.example/sse" },
        },
      }),
      new Set(),
    );
    expect(byTransport).toEqual({
      ok: false,
      error: { kind: "invalid-server", name: "stream", reason: "unsupported-sse" },
    });
  });
});
