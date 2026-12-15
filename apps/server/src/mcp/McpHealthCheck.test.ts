// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture HTTP server for probing non-JSON-RPC responses
import * as NodeHttp from "node:http";
import { DEFAULT_SERVER_SETTINGS, type McpServerConfig } from "@harpia/contracts";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerSettingsService } from "../serverSettings.ts";
import * as McpHealthCheck from "./McpHealthCheck.ts";

const serversToClose: Array<NodeHttp.Server> = [];

afterEach(async () => {
  await Promise.all(
    serversToClose.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

function makeProbeLayer(mcpServers: Readonly<Record<string, McpServerConfig>>) {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers,
  };
  const settingsLayer = Layer.succeed(ServerSettingsService, {
    getSettings: Effect.succeed(settings),
  } as unknown as ServerSettingsService["Service"]);
  return McpHealthCheck.layer.pipe(Layer.provide(settingsLayer));
}

describe("McpHealthCheck", () => {
  it.effect("returns disabled status without spawning or connecting", () =>
    Effect.gen(function* () {
      const health = yield* McpHealthCheck.McpHealthCheck;
      const result = yield* health.probeServer({ name: "off" });
      expect(result.status).toBe("disabled");
      expect(result.tools).toEqual([]);
      expect(result.latencyMs).toBe(0);
    }).pipe(
      Effect.provide(
        makeProbeLayer({
          off: {
            enabled: false,
            transport: {
              type: "stdio",
              command: "nonexistent-command-that-should-not-run",
              args: [],
              env: [],
            },
          },
        }),
      ),
    ),
  );

  it.effect("completes stdio handshake and discovers tools", () =>
    Effect.gen(function* () {
      const health = yield* McpHealthCheck.McpHealthCheck;
      const result = yield* health.probeServer({ name: "mock-stdio" });
      expect(result.status).toBe("connected");
      expect(result.serverInfo).toEqual({ name: "mock-server", version: "1.2.3" });
      expect(result.tools).toEqual([{ name: "ping", description: "Checks connectivity" }]);
    }).pipe(
      Effect.provide(
        makeProbeLayer({
          "mock-stdio": {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [
                "-e",
                `
                  const readline = require("node:readline");
                  const rl = readline.createInterface({ input: process.stdin });
                  rl.on("line", (line) => {
                    const msg = JSON.parse(line);
                    if (msg.id === 1) {
                      process.stdout.write(JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        result: { serverInfo: { name: "mock-server", version: "1.2.3" } }
                      }) + "\\n");
                    } else if (msg.id === 2) {
                      process.stdout.write(JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        result: { tools: [{ name: "ping", description: "Checks connectivity" }] }
                      }) + "\\n");
                    }
                  });
                `,
              ],
              env: [],
            },
          },
        }),
      ),
    ),
  );

  it.effect("handles immediate stdio process exit without crashing on EPIPE", () =>
    Effect.gen(function* () {
      const health = yield* McpHealthCheck.McpHealthCheck;
      const result = yield* health.probeServer({ name: "fast-exit" });
      expect(result.status).toBe("error");
      expect(result.tools).toEqual([]);
      expect(result.error).toBeDefined();
    }).pipe(
      Effect.provide(
        makeProbeLayer({
          "fast-exit": {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: ["-e", "process.exit(1)"],
              env: [],
            },
          },
        }),
      ),
    ),
  );

  it.effect("scrubs sensitive env values from stdio error output", () =>
    Effect.gen(function* () {
      const health = yield* McpHealthCheck.McpHealthCheck;
      const result = yield* health.probeServer({ name: "leaky-stdio" });
      expect(result.status).toBe("error");
      expect(result.error).toContain("[REDACTED]");
      expect(result.error).not.toContain("super-secret-token-999");
    }).pipe(
      Effect.provide(
        makeProbeLayer({
          "leaky-stdio": {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [
                "-e",
                `process.stderr.write("Auth failed for " + process.env.API_TOKEN + "\\n"); process.exit(1);`,
              ],
              env: [{ name: "API_TOKEN", value: "super-secret-token-999", sensitive: true }],
            },
          },
        }),
      ),
    ),
  );

  it.effect("rejects HTTP 200 responses that are not valid MCP JSON-RPC", () =>
    Effect.gen(function* () {
      const port = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            const server = NodeHttp.createServer((_req, res) => {
              res.writeHead(200, { "content-type": "text/html" });
              res.end("<html><body>Not an MCP server</body></html>");
            });
            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
              serversToClose.push(server);
              const addr = server.address();
              if (addr && typeof addr === "object") {
                resolve(addr.port);
              } else {
                reject(new Error("Failed to bind ephemeral port"));
              }
            });
          }),
      );

      const result = yield* Effect.gen(function* () {
        const health = yield* McpHealthCheck.McpHealthCheck;
        return yield* health.probeServer({ name: "html-http" });
      }).pipe(
        Effect.provide(
          makeProbeLayer({
            "html-http": {
              enabled: true,
              transport: {
                type: "http",
                url: `http://127.0.0.1:${port}/mcp`,
                headers: [],
              },
            },
          }),
        ),
      );

      expect(result.status).toBe("error");
      expect(result.error).toBe("Invalid MCP JSON-RPC response.");
    }),
  );

  it.effect("ignores trailing SSE notifications when parsing MCP HTTP responses", () =>
    Effect.gen(function* () {
      const port = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            const server = NodeHttp.createServer((req, res) => {
              const chunks: Buffer[] = [];
              req.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
              });
              req.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const payload = JSON.parse(raw) as { id?: number; method?: string };
                if (payload.id === 1) {
                  res.writeHead(200, { "content-type": "text/event-stream" });
                  res.end(
                    [
                      "event: message",
                      `data: ${JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        result: { serverInfo: { name: "sse-server", version: "2.0.0" } },
                      })}`,
                      "",
                      "event: message",
                      `data: ${JSON.stringify({
                        jsonrpc: "2.0",
                        method: "notifications/message",
                        params: { level: "info", data: "initialized" },
                      })}`,
                      "",
                    ].join("\n"),
                  );
                } else if (payload.id === 2) {
                  res.writeHead(200, { "content-type": "text/event-stream" });
                  res.end(
                    [
                      "event: message",
                      `data: ${JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        result: { tools: [{ name: "search", description: "Search docs" }] },
                      })}`,
                      "",
                      "event: message",
                      `data: ${JSON.stringify({
                        jsonrpc: "2.0",
                        method: "notifications/progress",
                        params: { progress: 1 },
                      })}`,
                      "",
                    ].join("\n"),
                  );
                } else {
                  res.writeHead(202);
                  res.end();
                }
              });
            });
            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
              serversToClose.push(server);
              const addr = server.address();
              if (addr && typeof addr === "object") {
                resolve(addr.port);
              } else {
                reject(new Error("Failed to bind ephemeral port"));
              }
            });
          }),
      );

      const result = yield* Effect.gen(function* () {
        const health = yield* McpHealthCheck.McpHealthCheck;
        return yield* health.probeServer({ name: "sse-http" });
      }).pipe(
        Effect.provide(
          makeProbeLayer({
            "sse-http": {
              enabled: true,
              transport: {
                type: "http",
                url: `http://127.0.0.1:${port}/mcp`,
                headers: [],
              },
            },
          }),
        ),
      );

      expect(result.status).toBe("connected");
      expect(result.serverInfo).toEqual({ name: "sse-server", version: "2.0.0" });
      expect(result.tools).toEqual([{ name: "search", description: "Search docs" }]);
    }),
  );

  it.effect("ignores stdio server-initiated requests colliding with client request IDs", () =>
    Effect.gen(function* () {
      const health = yield* McpHealthCheck.McpHealthCheck;
      const result = yield* health.probeServer({ name: "server-req-stdio" });
      expect(result.status).toBe("connected");
      expect(result.serverInfo).toEqual({ name: "stdio-req-server", version: "3.0.0" });
      expect(result.tools).toEqual([{ name: "echo" }]);
    }).pipe(
      Effect.provide(
        makeProbeLayer({
          "server-req-stdio": {
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [
                "-e",
                `
                  const readline = require("node:readline");
                  const rl = readline.createInterface({ input: process.stdin });
                  rl.on("line", (line) => {
                    const msg = JSON.parse(line);
                    if (msg.id === 1) {
                      process.stdout.write(JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "roots/list",
                        params: {}
                      }) + "\\n");
                      process.stdout.write(JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        result: { serverInfo: { name: "stdio-req-server", version: "3.0.0" } }
                      }) + "\\n");
                    } else if (msg.id === 2) {
                      process.stdout.write(JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        method: "ping",
                        params: {}
                      }) + "\\n");
                      process.stdout.write(JSON.stringify({
                        jsonrpc: "2.0",
                        id: 2,
                        result: { tools: [{ name: "echo" }] }
                      }) + "\\n");
                    }
                  });
                `,
              ],
              env: [],
            },
          },
        }),
      ),
    ),
  );
});
