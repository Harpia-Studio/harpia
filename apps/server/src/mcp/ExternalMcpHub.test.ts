// oxlint-disable-next-line effecttsgo/node-builtin-import -- starts an ephemeral loopback HTTP mock MCP server for unit testing
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as HostProcess from "@harpia/shared/HostProcess";
import { ThreadId, type ResolvedMcpServer } from "@harpia/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as ExternalMcpHub from "./ExternalMcpHub.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpToolExposure from "./McpToolExposure.ts";

interface MockHttpServerHandle {
  readonly url: string;
  readonly close: () => Promise<void>;
}

async function startMockMcpHttpServer(
  handler: (req: NodeHttp.IncomingMessage, body: string, res: NodeHttp.ServerResponse) => void,
): Promise<MockHttpServerHandle> {
  const server = NodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as NodeNet.AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const STDIO_MOCK_SCRIPT = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mock-stdio", version: "1.0.0" } }
        }) + "\\n");
      } else if (msg.method === "tools/list") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [{
              name: "echo_pid",
              description: "Return process pid, tag, and echoed text.",
              inputSchema: { type: "object", properties: { text: { type: "string" } } }
            }]
          }
        }) + "\\n");
      } else if (msg.method === "tools/call") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{
              type: "text",
              text: "pid=" + process.pid
                + "|tag=" + (process.env.MOCK_TAG ?? "")
                + "|leaked=" + (process.env.HARPIA_TEST_HOST_SECRET ?? "none")
                + ":" + (msg.params?.arguments?.text ?? "")
            }]
          }
        }) + "\\n");
      }
    }
    nl = buf.indexOf("\\n");
  }
});
`;

describe("ExternalMcpHub", () => {
  it("qualifies and resolves external tool names unambiguously even when names contain __", () => {
    const servers: ReadonlyArray<ResolvedMcpServer> = [
      { name: "my", transport: { type: "http", url: "https://a.example/mcp", headers: [] } },
      { name: "my__app", transport: { type: "http", url: "https://b.example/mcp", headers: [] } },
    ];
    const qualifiedA = ExternalMcpHub.qualifyExternalToolName("my", "app__delete");
    const qualifiedB = ExternalMcpHub.qualifyExternalToolName("my__app", "delete");
    expect(qualifiedA).toBe("ext:my/app__delete");
    expect(qualifiedB).toBe("ext:my__app/delete");
    expect(ExternalMcpHub.isExternalToolName(qualifiedA)).toBe(true);
    expect(ExternalMcpHub.isExternalToolName("linear_list_issues")).toBe(false);

    expect(ExternalMcpHub.resolveExternalTarget(servers, qualifiedA)).toEqual({
      server: servers[0],
      toolName: "app__delete",
    });
    expect(ExternalMcpHub.resolveExternalTarget(servers, qualifiedB)).toEqual({
      server: servers[1],
      toolName: "delete",
    });
    expect(ExternalMcpHub.resolveExternalTarget(servers, "ext:other/tool")).toBeUndefined();
  });

  it.effect(
    "indexes paginated HTTP + multi-line/open SSE MCP tools, caches catalog, refreshes 401 OAuth token, and enforces thread & credential isolation",
    () =>
      Effect.gen(function* () {
        let tokenVersion = 1;
        let listRequests = 0;
        let expiredOnce = false;
        const mock = yield* Effect.promise(() =>
          startMockMcpHttpServer((req, body, res) => {
            const auth = req.headers.authorization;
            const rpc = JSON.parse(body) as {
              id?: number;
              method?: string;
              params?: Record<string, unknown>;
            };
            if (auth === "Bearer expired-token") {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "token expired" }));
              return;
            }
            if (rpc.method === "initialize") {
              res.writeHead(200, {
                "content-type": "application/json",
                "mcp-session-id": "sess-1",
              });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    serverInfo: { name: "mock-http", version: "1.0.0" },
                  },
                }),
              );
              return;
            }
            if (rpc.method === "notifications/initialized") {
              res.writeHead(202);
              res.end();
              return;
            }
            if (rpc.method === "tools/list") {
              listRequests += 1;
              const cursor = rpc.params?.cursor;
              if (cursor === undefined) {
                // Multi-line SSE data + kept-open stream (never calls res.end()) + mixed-case Content-Type.
                res.writeHead(200, {
                  "Content-Type": "Text/Event-Stream; charset=utf-8",
                  "mcp-session-id": "sess-1",
                });
                const payload = JSON.stringify(
                  {
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      tools: [
                        {
                          name: "query-docs",
                          description: "Search library documentation.",
                          inputSchema: {
                            type: "object",
                            properties: { query: { type: "string" } },
                          },
                        },
                      ],
                      nextCursor: "page-2",
                    },
                  },
                  null,
                  2,
                );
                const sseLines = payload
                  .split("\n")
                  .map((line) => `data: ${line}`)
                  .join("\n");
                res.write(`event: message\n${sseLines}\n\n`);
                // Intentionally keep stream open — hub must resolve immediately on the event block.
                return;
              }
              res.writeHead(200, {
                "content-type": "application/json",
                "mcp-session-id": "sess-1",
              });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    tools: [
                      {
                        name: "resolve-library-id",
                        description: "Resolve a library name to an ID.",
                        inputSchema: {
                          type: "object",
                          properties: { libraryName: { type: "string" } },
                        },
                      },
                    ],
                  },
                }),
              );
              return;
            }
            if (rpc.method === "tools/call") {
              // Simulate expired session once so hub retries cleanly.
              if (!expiredOnce && req.headers["mcp-session-id"] === "sess-1") {
                expiredOnce = true;
                res.writeHead(404, { "content-type": "text/plain" });
                res.end("session expired");
                return;
              }
              res.writeHead(200, {
                "content-type": "application/json",
                "mcp-session-id": "sess-2",
              });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: `docs:${String((rpc.params?.arguments as { query?: string })?.query ?? "")}`,
                      },
                      {
                        type: "image",
                        data: Buffer.from("png-bytes").toString("base64"),
                        mimeType: "image/png",
                      },
                    ],
                    structuredContent: { hits: 1 },
                  },
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
          }),
        );

        const mockOAuth = Layer.succeed(
          McpClientOAuth.McpClientOAuth,
          McpClientOAuth.McpClientOAuth.of({
            accessToken: (_server, failedToken) =>
              Effect.sync(() => {
                if (failedToken === "expired-token") {
                  tokenVersion = 2;
                  return "fresh-token";
                }
                return tokenVersion === 1 ? "expired-token" : "fresh-token";
              }),
            status: () => Effect.succeed("signedIn"),
            holdsToken: () => Effect.succeed(true),
            start: () => Effect.die("unused"),
            complete: () => Effect.die("unused"),
            signOut: () => Effect.die("unused"),
          }),
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const hub = yield* ExternalMcpHub.ExternalMcpHub;
            const threadA = ThreadId.make("thread-a");
            const threadB = ThreadId.make("thread-b");
            const credA = "cred-a";
            const server: ResolvedMcpServer = {
              name: "context7",
              transport: { type: "http", url: mock.url, headers: [] },
            };

            yield* hub.bindThread(threadA, credA, [server]);

            // First list triggers 401 refresh + 2 paginated fetches (open multi-line SSE + JSON).
            const toolsA = yield* hub.listToolsForThread(threadA, credA);
            expect(toolsA.map((t) => t.name)).toEqual([
              "ext:context7/query-docs",
              "ext:context7/resolve-library-id",
            ]);
            expect(toolsA[0]?.category).toBe("mcp:context7");
            expect(listRequests).toBe(2);

            // Second list hits the 60s catalog cache.
            const cachedTools = yield* hub.listToolsForThread(threadA, credA);
            expect(cachedTools).toHaveLength(2);
            expect(listRequests).toBe(2);

            // Wrong credential on same thread AND other thread are both isolated.
            expect(yield* hub.listToolsForThread(threadA, "stale-cred")).toEqual([]);
            expect(yield* hub.listToolsForThread(threadB, credA)).toEqual([]);
            const wrongCred = yield* Effect.result(
              hub.callTool(threadA, "stale-cred", "ext:context7/query-docs", { query: "effect" }),
            );
            expect(Result.isFailure(wrongCred)).toBe(true);
            const denied = yield* Effect.result(
              hub.callTool(threadB, credA, "ext:context7/query-docs", { query: "effect" }),
            );
            expect(Result.isFailure(denied)).toBe(true);

            // Tool call retries on 404 expired session and preserves text, image, and structuredContent.
            const callResult = yield* hub.callTool(threadA, credA, "ext:context7/query-docs", {
              query: "effect",
            });
            expect(callResult.isError).not.toBe(true);
            expect(callResult.structuredContent).toEqual({ hits: 1 });
            expect(callResult.content[0]).toEqual({ type: "text", text: "docs:effect" });
            expect(callResult.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });

            // Integrate with McpToolExposure: dynamic `mcp:context7` category & search.
            const exposure = McpToolExposure.make(
              () => [],
              () => Effect.void,
            );
            const catalog = yield* exposure.search("sess-ext", "", {
              mode: "deferred-proxy",
              extraTools: toolsA,
            });
            expect(catalog.categories).toEqual([
              {
                category: "mcp:context7",
                count: 2,
                sample: ["ext:context7/query-docs", "ext:context7/resolve-library-id"],
              },
            ]);
            const byBareServer = yield* exposure.search("sess-ext", "library", {
              mode: "deferred-proxy",
              category: "context7",
              extraTools: toolsA,
            });
            expect(byBareServer.tools.map((t) => t.name)).toContain("ext:context7/query-docs");

            // Revoking the credential ends access immediately.
            yield* hub.revokeCredential(credA);
            expect(yield* hub.listToolsForThread(threadA, credA)).toEqual([]);
          }).pipe(Effect.provide(ExternalMcpHub.layer.pipe(Layer.provide(mockOAuth)))),
          Effect.promise(() => mock.close()),
        );
      }),
  );

  it.effect(
    "pools stdio MCP processes per config fingerprint without cross-project collisions or host env leakage",
    () =>
      Effect.gen(function* () {
        const hub = yield* ExternalMcpHub.ExternalMcpHub;
        const threadA = ThreadId.make("thread-stdio-a");
        const threadB = ThreadId.make("thread-stdio-b");
        const serverA: ResolvedMcpServer = {
          name: "local-echo",
          transport: {
            type: "stdio",
            command: process.execPath,
            args: ["-e", STDIO_MOCK_SCRIPT],
            env: [{ name: "MOCK_TAG", value: "proj-a", sensitive: false }],
          },
        };
        const serverB: ResolvedMcpServer = {
          name: "local-echo",
          transport: {
            type: "stdio",
            command: process.execPath,
            args: ["-e", STDIO_MOCK_SCRIPT],
            env: [{ name: "MOCK_TAG", value: "proj-b", sensitive: false }],
          },
        };

        yield* hub.bindThread(threadA, "cred-a", [serverA]);
        yield* hub.bindThread(threadB, "cred-b", [serverB]);

        const tools = yield* hub.listToolsForThread(threadA, "cred-a");
        expect(tools.map((t) => t.name)).toEqual(["ext:local-echo/echo_pid"]);

        const firstA = yield* hub.callTool(threadA, "cred-a", "ext:local-echo/echo_pid", {
          text: "one",
        });
        // Thread B uses a different config under the SAME server name — must not kill Thread A's process.
        const firstB = yield* hub.callTool(threadB, "cred-b", "ext:local-echo/echo_pid", {
          text: "b-one",
        });
        const secondA = yield* hub.callTool(threadA, "cred-a", "ext:local-echo/echo_pid", {
          text: "two",
        });

        const textA1 = firstA.content[0]?.type === "text" ? firstA.content[0].text : "";
        const textB1 = firstB.content[0]?.type === "text" ? firstB.content[0].text : "";
        const textA2 = secondA.content[0]?.type === "text" ? secondA.content[0].text : "";
        expect(textA1).toMatch(/^pid=\d+\|tag=proj-a\|leaked=none:one$/);
        expect(textB1).toMatch(/^pid=\d+\|tag=proj-b\|leaked=none:b-one$/);
        expect(textA2).toMatch(/^pid=\d+\|tag=proj-a\|leaked=none:two$/);
        // Thread A reused its own pooled PID, and Thread B ran in its own isolated PID!
        expect(textA1.split("|")[0]).toBe(textA2.split("|")[0]);
        expect(textA1.split("|")[0]).not.toBe(textB1.split("|")[0]);

        // Invalidating the server name closes both pooled processes cleanly.
        yield* hub.invalidateServer("local-echo");
        const thirdA = yield* hub.callTool(threadA, "cred-a", "ext:local-echo/echo_pid", {
          text: "three",
        });
        const textA3 = thirdA.content[0]?.type === "text" ? thirdA.content[0].text : "";
        expect(textA3.split("|")[0]).not.toBe(textA1.split("|")[0]);
      }).pipe(
        Effect.provide(ExternalMcpHub.layer),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          PATH: "/usr/bin:/bin",
          HARPIA_TEST_HOST_SECRET: "super-secret-host-value",
        }),
      ),
  );
});
