// oxlint-disable-next-line effecttsgo/node-builtin-import -- Ephemeral loopback HTTP fixture for testing WakaTime API transport.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  encodeUtf8Base64,
  formatCodingDuration,
  normalizeWakaTimeApiUrl,
  selectRelayProject,
} from "./WakaTimeRelay.ts";
import * as WakaTimeService from "./WakaTimeService.ts";

const makeTestLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(baseDir, { prefix: "t3-wakatime-test-" });
  const secretStoreLayer = ServerSecretStore.layer.pipe(
    Layer.provide(configLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const wakatimeLayer = WakaTimeService.layer.pipe(
    Layer.provide(secretStoreLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(
    configLayer,
    secretStoreLayer,
    wakatimeLayer,
    NodeCrypto.layer,
    FetchHttpClient.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

describe("WakaTimeRelay", () => {
  it("validates API URLs, formats durations, and rotates weighted Relay projects deterministically", () => {
    expect(normalizeWakaTimeApiUrl("https://api.wakatime.com/api/v1/")).toBe(
      "https://api.wakatime.com/api/v1",
    );
    expect(normalizeWakaTimeApiUrl("https://user:pass@api.wakatime.com/api/v1")).toBeNull();
    expect(normalizeWakaTimeApiUrl("file:///etc/passwd")).toBeNull();

    expect(formatCodingDuration(0)).toBe("0m");
    expect(formatCodingDuration(2700)).toBe("45m");
    expect(formatCodingDuration(8040)).toBe("2h 14m");
    expect(encodeUtf8Base64("waka_abc")).toBe(Buffer.from("waka_abc").toString("base64"));

    const projects = [
      { projectId: "p1", name: "backend", weight: 2, enabled: true },
      { projectId: "p2", name: "frontend", weight: 1, enabled: true },
      { projectId: "p3", name: "paused", weight: 5, enabled: false },
    ];
    // Total weight = 3, bucket size = 30m: slots 0,1 -> backend, slot 2 -> frontend, slot 3 -> backend.
    const slotMs = 30 * 60_000;
    expect(selectRelayProject(projects, 30, 0)?.name).toBe("backend");
    expect(selectRelayProject(projects, 30, slotMs)?.name).toBe("backend");
    expect(selectRelayProject(projects, 30, slotMs * 2)?.name).toBe("frontend");
    expect(selectRelayProject(projects, 30, slotMs * 3)?.name).toBe("backend");
  });
});

describe("WakaTimeService", () => {
  it.effect(
    "queues heartbeats offline, flushes batches online, applies Relay attribution, and protects credentials",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wakatime-http-" });
          let failHeartbeats = true;
          let todayCalls = 0;
          const receivedAuthHeaders: string[] = [];
          const receivedHeartbeats: Array<Record<string, unknown>> = [];

          const endpoint = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                  (resolve, reject) => {
                    const server = NodeHttp.createServer((req, res) => {
                      if (req.headers.authorization) {
                        receivedAuthHeaders.push(req.headers.authorization);
                      }
                      const chunks: Buffer[] = [];
                      req.on("data", (chunk: Buffer) => chunks.push(chunk));
                      req.on("end", () => {
                        res.setHeader("content-type", "application/json");
                        if (req.url === "/api/v1/users/current/status_bar/today") {
                          todayCalls += 1;
                          res.end(
                            JSON.stringify({
                              data: {
                                grand_total: {
                                  total_seconds: 8040,
                                  text: "2 hrs 14 mins",
                                },
                              },
                            }),
                          );
                          return;
                        }
                        if (req.url === "/api/v1/users/current/heartbeats.bulk") {
                          if (failHeartbeats) {
                            res.statusCode = 503;
                            res.end(JSON.stringify({ error: "offline" }));
                            return;
                          }
                          const batch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Array<
                            Record<string, unknown>
                          >;
                          receivedHeartbeats.push(...batch);
                          res.statusCode = 202;
                          res.end(JSON.stringify({ responses: batch.map(() => [null, 201]) }));
                          return;
                        }
                        res.statusCode = 404;
                        res.end(JSON.stringify({ error: "not found" }));
                      });
                    });
                    server.on("error", reject);
                    server.listen(0, "127.0.0.1", () => {
                      const addr = server.address();
                      if (addr && typeof addr !== "string") {
                        resolve({ server, port: addr.port });
                      } else {
                        reject(new Error("Unable to bind loopback port"));
                      }
                    });
                  },
                ),
            ),
            ({ server }) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve());
                  }),
              ),
          );

          yield* Effect.gen(function* () {
            const service = yield* WakaTimeService.WakaTimeService;

            // Reject invalid API URL and invalid secret reference.
            const badUrl = yield* Effect.exit(
              service.updateConfig({ apiUrl: "ftp://example.com" }),
            );
            expect(badUrl._tag).toBe("Failure");
            const badRef = yield* Effect.exit(
              service.updateConfig({ credentialSecretRef: "plain-text" }),
            );
            expect(badRef._tag).toBe("Failure");

            const saved = yield* service.updateConfig({
              enabled: true,
              apiUrl: `http://127.0.0.1:${endpoint.port}/api/v1`,
              authMode: "api_key",
              credential: "waka_super_secret",
              relayEnabled: true,
              relayProjects: [
                { projectId: "proj-1", name: "bidchex-relay", weight: 1, enabled: true },
              ],
            });
            expect(saved.config.hasCredential).toBe(true);
            expect(JSON.stringify(saved.config)).not.toContain("waka_super_secret");

            // While backend returns 503, heartbeat remains durably queued.
            const offlineStatus = yield* service.recordHeartbeat({
              entity: "/repos/bidchex-backend/src/index.ts",
              project: "bidchex-backend",
              branch: "main",
              category: "ai coding",
            });
            expect(offlineStatus.pendingQueueCount).toBe(1);
            expect(offlineStatus.lastError).toContain("HTTP 503");

            // Duplicate non-write heartbeat within interval is deduplicated.
            const dedupStatus = yield* service.recordHeartbeat({
              entity: "/repos/bidchex-backend/src/index.ts",
              project: "bidchex-backend",
              branch: "main",
              category: "ai coding",
            });
            expect(dedupStatus.pendingQueueCount).toBe(1);

            // Explicit write heartbeat bypasses deduplication and queues a second entry.
            const writeStatus = yield* service.recordHeartbeat({
              entity: "/repos/bidchex-backend/src/index.ts",
              project: "bidchex-backend",
              branch: "main",
              isWrite: true,
            });
            expect(writeStatus.pendingQueueCount).toBe(2);

            // Come back online and flush durable offline queue.
            failHeartbeats = false;
            const flush = yield* service.flushQueue();
            expect(flush.sentCount).toBe(2);
            expect(flush.remainingQueueCount).toBe(0);
            expect(flush.lastError).toBeNull();
            expect(receivedHeartbeats).toHaveLength(2);
            expect(receivedHeartbeats[0]?.project).toBe("bidchex-relay");
            expect(receivedAuthHeaders[0]).toBe(`Basic ${encodeUtf8Base64("waka_super_secret")}`);

            // Switch to OAuth Bearer mode and verify connection + today summary caching.
            yield* service.updateConfig({
              authMode: "oauth_bearer",
              credential: "oauth_tok_123",
            });
            const testResult = yield* service.testConnection();
            expect(testResult.ok).toBe(true);
            expect(testResult.todaySeconds).toBe(8040);
            expect(testResult.todayText).toBe("2 hrs 14 mins");
            expect(receivedAuthHeaders.at(-1)).toBe("Bearer oauth_tok_123");

            // Cached refresh does not re-hit API unless forced.
            const callsBefore = todayCalls;
            yield* service.refreshToday();
            expect(todayCalls).toBe(callsBefore);
            yield* service.refreshToday({ force: true });
            expect(todayCalls).toBe(callsBefore + 1);

            // Clearing credential resets hasCredential and connected state.
            const cleared = yield* service.updateConfig({ credential: null });
            expect(cleared.config.hasCredential).toBe(false);
            expect(cleared.status.connected).toBe(false);
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
