// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temp git fixtures for WakaTime tests.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Ephemeral loopback HTTP fixture for WakaTime tests.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path helpers for temp git fixtures.
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WakaTimeActivityWorker from "./WakaTimeActivityWorker.ts";
import {
  detectLanguageFromPath,
  maskWakaTimeApiKey,
  readLocalWakaTimeConfig,
  resolveWakaTimeTarget,
} from "./WakaTimeProjectResolver.ts";
import {
  encodeUtf8Base64,
  evaluateActivePriority,
  formatCodingDuration,
  matchesPriorityRule,
  normalizeWakaTimeApiUrl,
  selectRelayProject,
} from "./WakaTimeRelay.ts";
import * as WakaTimeService from "./WakaTimeService.ts";

const makeTestLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(baseDir, { prefix: "harpia-wakatime-test-" });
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

describe("WakaTimeProjectResolver", () => {
  it.effect(
    "resolves single repos, multi-root sub-repos, and git worktrees strictly to real repo/folder names",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-wt-resolver-" });

          // Multi-root workspace: <root>/bidchex-repos/{bidchex-backend,bidchex-frontend}
          const multiRoot = NodePath.join(root, "bidchex-repos");
          const backendRepo = NodePath.join(multiRoot, "bidchex-backend");
          const frontendRepo = NodePath.join(multiRoot, "bidchex-frontend");
          NodeFS.mkdirSync(NodePath.join(backendRepo, ".git", "worktrees", "ws-feat-auth"), {
            recursive: true,
          });
          NodeFS.mkdirSync(NodePath.join(backendRepo, "src"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(frontendRepo, ".git"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(backendRepo, "src", "auth.ts"), "export {};\n");

          // Single-repo worktree in an unrelated temp directory: <root>/worktrees/ws-feat-auth
          const singleWorktree = NodePath.join(root, "worktrees", "ws-feat-auth");
          NodeFS.mkdirSync(NodePath.join(singleWorktree, "src"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(singleWorktree, ".git"),
            `gitdir: ${NodePath.join(backendRepo, ".git", "worktrees", "ws-feat-auth")}\n`,
          );
          NodeFS.writeFileSync(NodePath.join(singleWorktree, "src", "orders.ts"), "export {};\n");

          // Multi-root worktree wrapper: <root>/worktrees/ws-multi-123/bidchex-backend
          const multiWorktree = NodePath.join(root, "worktrees", "ws-multi-123");
          const multiWorktreeBackend = NodePath.join(multiWorktree, "bidchex-backend");
          NodeFS.mkdirSync(NodePath.join(multiWorktreeBackend, "src"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(multiWorktreeBackend, ".git"),
            `gitdir: ${NodePath.join(backendRepo, ".git", "worktrees", "ws-feat-auth")}\n`,
          );
          NodeFS.writeFileSync(
            NodePath.join(multiWorktreeBackend, "src", "payments.ts"),
            "export {};\n",
          );

          // 1. File inside a child repo of multi-root -> child repo name ("bidchex-backend")
          const subRepoHit = resolveWakaTimeTarget({
            entityPath: "bidchex-backend/src/auth.ts",
            projectWorkspaceRoot: multiRoot,
          });
          expect(subRepoHit?.project).toBe("bidchex-backend");
          expect(subRepoHit?.language).toBe("TypeScript");

          // 2. Multi-root folder with no sub-repo file -> container folder name ("bidchex-repos")
          const multiRootHit = resolveWakaTimeTarget({
            projectWorkspaceRoot: multiRoot,
          });
          expect(multiRootHit?.project).toBe("bidchex-repos");

          // 3. Single-repo git worktree -> canonical repo name ("bidchex-backend"), NEVER "ws-feat-auth"
          const singleWorktreeHit = resolveWakaTimeTarget({
            entityPath: "src/orders.ts",
            worktreePath: singleWorktree,
            projectWorkspaceRoot: backendRepo,
          });
          expect(singleWorktreeHit?.project).toBe("bidchex-backend");
          expect(singleWorktreeHit?.language).toBe("TypeScript");

          // 4. Multi-root worktree with sub-repo file -> "bidchex-backend", NEVER "ws-multi-123"
          const multiWorktreeFileHit = resolveWakaTimeTarget({
            entityPath: "bidchex-backend/src/payments.ts",
            worktreePath: multiWorktree,
            projectWorkspaceRoot: multiRoot,
          });
          expect(multiWorktreeFileHit?.project).toBe("bidchex-backend");

          // 5. Multi-root worktree root (no file yet) -> "bidchex-repos", NEVER "ws-multi-123"
          const multiWorktreeRootHit = resolveWakaTimeTarget({
            worktreePath: multiWorktree,
            projectWorkspaceRoot: multiRoot,
          });
          expect(multiWorktreeRootHit?.project).toBe("bidchex-repos");

          // Language detection spot-checks
          expect(detectLanguageFromPath("/repo/Dockerfile")).toBe("Docker");
          expect(detectLanguageFromPath("/repo/schema.prisma")).toBe("Prisma");
          expect(detectLanguageFromPath("/repo/main.rs")).toBe("Rust");
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("reads ~/.wakatime.cfg safely and masks the API key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-wt-cfg-" });
        NodeFS.writeFileSync(
          NodePath.join(fakeHome, ".wakatime.cfg"),
          [
            "[settings]",
            "api_key = waka_12345678-abcd-ef00-9999",
            "api_url = https://wakapi.example.com/api/compat/wakatime/v1/",
            "",
          ].join("\n"),
        );

        const parsed = readLocalWakaTimeConfig(fakeHome);
        expect(parsed.publicInfo.found).toBe(true);
        expect(parsed.publicInfo.hasApiKey).toBe(true);
        expect(parsed.publicInfo.maskedApiKey).toBe("waka_••••9999");
        expect(parsed.publicInfo.apiUrl).toBe("https://wakapi.example.com/api/compat/wakatime/v1");
        expect(parsed.apiKey).toBe("waka_12345678-abcd-ef00-9999");
        expect(maskWakaTimeApiKey("short")).toBe("••••••••");
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});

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
    const slotMs = 30 * 60_000;
    expect(selectRelayProject(projects, 30, 0)?.name).toBe("backend");
    expect(selectRelayProject(projects, 30, slotMs)?.name).toBe("backend");
    expect(selectRelayProject(projects, 30, slotMs * 2)?.name).toBe("frontend");
    expect(selectRelayProject(projects, 30, slotMs * 3)?.name).toBe("backend");
  });
});

describe("WakaTimeService", () => {
  it.effect(
    "queues heartbeats offline, handles partial bulk responses, tracks recent history, and protects credentials",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-wakatime-http-" });
          let failMode: "offline" | "partial" | "rate_limit" | "ok" = "offline";
          let todayCalls = 0;
          let bulkPostCalls = 0;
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
                          bulkPostCalls += 1;
                          if (failMode === "offline") {
                            res.statusCode = 503;
                            res.end(JSON.stringify({ error: "offline" }));
                            return;
                          }
                          if (failMode === "rate_limit") {
                            res.statusCode = 429;
                            res.setHeader("retry-after", "60");
                            res.end(JSON.stringify({ error: "Too many heartbeats" }));
                            return;
                          }
                          const batch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Array<
                            Record<string, unknown>
                          >;
                          receivedHeartbeats.push(...batch);
                          res.statusCode = 202;
                          if (failMode === "partial" && batch.length === 2) {
                            // First accepted (201), second transient 429 (must stay queued for retry).
                            res.end(
                              JSON.stringify({
                                responses: [
                                  [{ id: "hb-1" }, 201],
                                  [{ error: "rate limited" }, 429],
                                ],
                              }),
                            );
                            return;
                          }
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
            });
            expect(saved.config.hasCredential).toBe(true);
            expect(saved.config.trackOpenChats).toBe(true);
            expect(saved.config.heartbeatIntervalSeconds).toBe(120);
            expect(JSON.stringify(saved.config)).not.toContain("waka_super_secret");

            // While backend returns 503, heartbeat remains durably queued.
            const offlineStatus = yield* service.recordHeartbeat({
              entity: "/repos/bidchex-repos/bidchex-backend/src/index.ts",
              project: "bidchex-backend",
              branch: "main",
              language: "TypeScript",
              category: "ai coding",
              source: "file",
            });
            expect(offlineStatus.pendingQueueCount).toBe(1);
            expect(offlineStatus.lastError).toContain("HTTP 503");

            // Duplicate non-write heartbeat within interval is deduplicated.
            const dedupStatus = yield* service.recordHeartbeat({
              entity: "/repos/bidchex-repos/bidchex-backend/src/index.ts",
              project: "bidchex-backend",
              branch: "main",
              category: "ai coding",
              source: "active_chat",
            });
            expect(dedupStatus.pendingQueueCount).toBe(1);

            // Heartbeat on a different file queues a second entry.
            const secondStatus = yield* service.recordHeartbeat({
              entity: "/repos/bidchex-repos/bidchex-frontend/src/app.tsx",
              project: "bidchex-frontend",
              branch: "main",
              isWrite: true,
              source: "file",
            });
            expect(secondStatus.pendingQueueCount).toBe(2);

            // Partial bulk response: 1st accepted (201), 2nd rate-limited (429) stays queued with real error detail and enters backoff.
            failMode = "partial";
            const partialFlush = yield* service.flushQueue();
            expect(partialFlush.sentCount).toBe(1);
            expect(partialFlush.remainingQueueCount).toBe(1);
            expect(partialFlush.lastError).toContain("HTTP 429");
            expect(partialFlush.lastError).toContain("rate limited");
            expect(receivedHeartbeats[0]?.project).toBe("bidchex-backend");
            expect(receivedHeartbeats[0]?.source).toBeUndefined();

            // Non-forced flush during 429 backoff must not hit WakaTime API again.
            const postsBeforeBackoff = bulkPostCalls;
            const skippedFlush = yield* service.flushQueue({ force: false });
            expect(skippedFlush.sentCount).toBe(0);
            expect(skippedFlush.remainingQueueCount).toBe(1);
            expect(bulkPostCalls).toBe(postsBeforeBackoff);

            // Forced flush (user clicking Flush) bypasses backoff and clears it on success.
            failMode = "ok";
            const finalFlush = yield* service.flushQueue();
            expect(finalFlush.sentCount).toBe(1);
            expect(finalFlush.remainingQueueCount).toBe(0);
            expect(finalFlush.lastError).toBeNull();
            expect(receivedHeartbeats.at(-1)?.project).toBe("bidchex-frontend");
            expect(receivedAuthHeaders[0]).toBe(`Basic ${encodeUtf8Base64("waka_super_secret")}`);

            // Deferred batching ({ flush: false }) queues multiple heartbeats and sends them in a single bulk POST.
            const postsBeforeBatch = bulkPostCalls;
            yield* service.recordHeartbeat(
              {
                entity: "/repos/bidchex-repos/bidchex-backend/src/batch-a.ts",
                project: "bidchex-backend",
                branch: "main",
                isWrite: true,
                source: "file",
              },
              { flush: false },
            );
            yield* service.recordHeartbeat(
              {
                entity: "/repos/bidchex-repos/bidchex-frontend/src/batch-b.tsx",
                project: "bidchex-frontend",
                branch: "main",
                isWrite: true,
                source: "file",
              },
              { flush: false },
            );
            expect(bulkPostCalls).toBe(postsBeforeBatch);

            // Top-level HTTP 429 with Retry-After surfaces JSON error and pauses automatic flushes & today polls.
            failMode = "rate_limit";
            const rateLimitedFlush = yield* service.flushQueue({ force: false });
            expect(rateLimitedFlush.sentCount).toBe(0);
            expect(rateLimitedFlush.remainingQueueCount).toBe(2);
            expect(rateLimitedFlush.lastError).toContain("HTTP 429");
            expect(rateLimitedFlush.lastError).toContain("Too many heartbeats");
            expect(bulkPostCalls).toBe(postsBeforeBatch + 1);

            const todayCallsBeforeBackoff = todayCalls;
            yield* service.refreshToday({ force: false });
            expect(todayCalls).toBe(todayCallsBeforeBackoff);

            failMode = "ok";
            const batchRecovered = yield* service.flushQueue();
            expect(batchRecovered.sentCount).toBe(2);
            expect(batchRecovered.remainingQueueCount).toBe(0);
            expect(batchRecovered.lastError).toBeNull();
            expect(bulkPostCalls).toBe(postsBeforeBatch + 2);

            const snapshotAfter = yield* service.getSnapshot();
            expect(snapshotAfter.status.sentCountSession).toBe(4);
            expect(snapshotAfter.status.recentHeartbeats.length).toBeGreaterThanOrEqual(4);
            expect(snapshotAfter.status.recentHeartbeats[0]?.project).toBe("bidchex-frontend");

            // Dual credentials: API key sends heartbeats (Basic) while Personal OAuth token reads today's hours (Bearer).
            const withOAuth = yield* service.updateConfig({
              oauthToken: "wakatok-personal-123",
            });
            expect(withOAuth.config.hasCredential).toBe(true);
            expect(withOAuth.config.hasOAuthToken).toBe(true);
            expect(JSON.stringify(withOAuth.config)).not.toContain("wakatok-personal-123");

            const testResult = yield* service.testConnection();
            expect(testResult.ok).toBe(true);
            expect(testResult.todaySeconds).toBe(8040);
            expect(testResult.todayText).toBe("2 hrs 14 mins");
            expect(receivedAuthHeaders.at(-1)).toBe("Bearer wakatok-personal-123");

            // Heartbeats continue using the API key (Basic) even when OAuth token is also set!
            yield* service.recordHeartbeat({
              entity: "/repos/bidchex-repos/bidchex-backend/src/dual.ts",
              project: "bidchex-backend",
              isWrite: true,
              source: "file",
            });
            expect(receivedAuthHeaders.at(-1)).toBe(
              `Basic ${encodeUtf8Base64("waka_super_secret")}`,
            );

            // Cached refresh does not re-hit API unless forced.
            const callsBefore = todayCalls;
            yield* service.refreshToday();
            expect(todayCalls).toBe(callsBefore);
            yield* service.refreshToday({ force: true });
            expect(todayCalls).toBe(callsBefore + 1);

            // Clearing credentials resets hasCredential, hasOAuthToken, and connected state.
            const cleared = yield* service.updateConfig({ credential: null, oauthToken: null });
            expect(cleared.config.hasCredential).toBe(false);
            expect(cleared.config.hasOAuthToken).toBe(false);
            expect(cleared.status.connected).toBe(false);
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});

describe("WakaTimeActivityWorker", () => {
  it.effect(
    "sends heartbeats for active non-settled chats with resolved repo names and skips settled threads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-wt-worker-" });
          const multiRoot = NodePath.join(root, "bidchex-repos");
          const backendRepo = NodePath.join(multiRoot, "bidchex-backend");
          NodeFS.mkdirSync(NodePath.join(backendRepo, ".git"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(backendRepo, "src"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(backendRepo, "src", "orders.ts"), "export {};\n");

          const projectId = ProjectId.make("proj-bidchex");
          const openThreadId = ThreadId.make("thread-open");
          const settledThreadId = ThreadId.make("thread-settled");

          const recorded: Array<{
            readonly project?: string;
            readonly entity: string;
            readonly source?: string;
            readonly flush?: boolean;
          }> = [];
          const flushCalls: Array<boolean | undefined> = [];
          let activeProjects: ReadonlyArray<string> = [];

          const stubWakaTime = WakaTimeService.WakaTimeService.of({
            getSnapshot: () =>
              Effect.succeed({
                config: {
                  enabled: true,
                  apiUrl: "https://api.wakatime.com/api/v1",
                  authMode: "api_key",
                  hasCredential: true,
                  hasOAuthToken: false,
                  credentialSecretRef: null,
                  trackAgentActivity: true,
                  trackOpenChats: true,
                  showInDetailsPanel: true,
                  heartbeatIntervalSeconds: 30,
                  relayEnabled: false,
                  relayProjects: [],
                  relayRotationMinutes: 30,
                  priorityProjects: [],
                },
                status: {
                  enabled: true,
                  connected: true,
                  pendingQueueCount: 0,
                  sentCountSession: 0,
                  lastHeartbeatAt: null,
                  lastFlushAt: null,
                  lastError: null,
                  todaySeconds: null,
                  todayText: null,
                  activeRelayProject: null,
                  activePriorityRule: null,
                  activeProjects: [...activeProjects],
                  suppressedProjects: [],
                  recentHeartbeats: [],
                },
                localConfig: {
                  found: false,
                  path: "/tmp/.wakatime.cfg",
                  hasApiKey: false,
                  maskedApiKey: null,
                  apiUrl: null,
                },
              }),
            updateConfig: () => Effect.die("unused"),
            testConnection: () => Effect.die("unused"),
            recordHeartbeat: (input, options) =>
              Effect.sync(() => {
                recorded.push({
                  ...(input.project === undefined ? {} : { project: input.project }),
                  entity: input.entity,
                  ...(input.source === undefined ? {} : { source: input.source }),
                  ...(options?.flush === undefined ? {} : { flush: options.flush }),
                });
                return {
                  enabled: true,
                  connected: true,
                  pendingQueueCount: 0,
                  sentCountSession: recorded.length,
                  lastHeartbeatAt: null,
                  lastFlushAt: null,
                  lastError: null,
                  todaySeconds: null,
                  todayText: null,
                  activeRelayProject: null,
                  activePriorityRule: null,
                  activeProjects: [...activeProjects],
                  suppressedProjects: [],
                  recentHeartbeats: [],
                };
              }),
            flushQueue: (options) =>
              Effect.sync(() => {
                flushCalls.push(options?.force);
                return { sentCount: 0, remainingQueueCount: 0, lastError: null };
              }),
            refreshToday: () =>
              Effect.succeed({
                enabled: true,
                connected: true,
                pendingQueueCount: 0,
                sentCountSession: recorded.length,
                lastHeartbeatAt: null,
                lastFlushAt: null,
                lastError: null,
                todaySeconds: 3600,
                todayText: "1 hr",
                activeRelayProject: null,
                activePriorityRule: null,
                activeProjects: [...activeProjects],
                suppressedProjects: [],
                recentHeartbeats: [],
              }),
            setActiveProjects: (projects) =>
              Effect.sync(() => {
                activeProjects = projects.map((item) =>
                  typeof item === "string" ? item : item.project,
                );
              }),
          });

          const stubProjectStore = ProjectStore.ProjectStoreV2.of({
            apply: () => Effect.void,
            get: (id) =>
              Effect.succeed(
                id === projectId
                  ? Option.some({
                      projectId,
                      title: "BidChex Custom Label",
                      hasCustomTitle: true,
                      workspaceRoot: multiRoot,
                      defaultModelSelection: null,
                      defaultThreadEnvMode: null,
                      autoPull: false,
                      faviconPath: null,
                      projectIcon: null,
                      scripts: [],
                      trackedFolders: [],
                      pinnedAt: null,
                      pinOrderKey: null,
                      archivedAt: null,
                      createdAt: "2026-12-14T00:00:00.000Z",
                      updatedAt: "2026-12-14T00:00:00.000Z",
                      deletedAt: null,
                    })
                  : Option.none(),
              ),
            list: () =>
              Effect.succeed([
                {
                  projectId,
                  title: "BidChex Custom Label",
                  hasCustomTitle: true,
                  workspaceRoot: multiRoot,
                  defaultModelSelection: null,
                  defaultThreadEnvMode: null,
                  autoPull: false,
                  faviconPath: null,
                  projectIcon: null,
                  scripts: [],
                  trackedFolders: [],
                  pinnedAt: null,
                  pinOrderKey: null,
                  archivedAt: null,
                  createdAt: "2026-12-14T00:00:00.000Z",
                  updatedAt: "2026-12-14T00:00:00.000Z",
                  deletedAt: null,
                },
              ]),
            findActiveByWorkspaceRoot: () => Effect.succeedNone,
            getShell: () => Effect.succeedNone,
            listShells: () => Effect.succeed([]),
          });

          const makeShell = (id: ThreadId, settled: boolean) => ({
            id,
            projectId,
            title: "Some thread title",
            branch: "feat/orders",
            worktreePath: null,
            archivedAt: null,
            settledOverride: settled ? ("settled" as const) : null,
            settledAt: settled ? "2026-12-14T01:00:00.000Z" : null,
            snoozedUntil: null,
            lineage: null,
          });

          const stubProjectionStore = {
            listActiveThreads: () =>
              Effect.succeed([
                {
                  id: openThreadId,
                  projectId,
                  title: "Open chat",
                  lineage: null,
                  delegatedFrom: null,
                  settledOverride: null,
                  settledAt: null,
                  snoozedUntil: null,
                  updatedAt: "2026-12-14T02:00:00.000Z",
                },
                {
                  id: settledThreadId,
                  projectId,
                  title: "Settled chat",
                  lineage: null,
                  delegatedFrom: null,
                  settledOverride: "settled" as const,
                  settledAt: "2026-12-14T01:00:00.000Z",
                  snoozedUntil: null,
                  updatedAt: "2026-12-14T01:00:00.000Z",
                },
              ]),
            getThreadShell: (id: ThreadId) => Effect.succeed(makeShell(id, id === settledThreadId)),
            findThread: (id: ThreadId) => Effect.succeed(makeShell(id, id === settledThreadId)),
          } as unknown as ProjectionStore.ProjectionStoreV2Shape;

          const stubOrchestrator = {
            streamDomainEvents: Stream.empty,
          } as unknown as Orchestrator.OrchestratorV2Shape;

          const worker = yield* WakaTimeActivityWorker.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(WakaTimeService.WakaTimeService, stubWakaTime),
                Layer.succeed(ProjectStore.ProjectStoreV2, stubProjectStore),
                Layer.succeed(ProjectionStore.ProjectionStoreV2, stubProjectionStore),
                Layer.succeed(Orchestrator.OrchestratorV2, stubOrchestrator),
              ),
            ),
          );

          // 1. Periodic tick before any file edit -> tracks open chat on "bidchex-repos" (NEVER projectId UUID or settled thread)
          yield* worker.runPeriodicTick();
          expect(recorded).toHaveLength(1);
          expect(recorded[0]?.project).toBe("bidchex-repos");
          expect(recorded[0]?.source).toBe("active_chat");
          expect(recorded[0]?.flush).toBe(false);
          expect(flushCalls).toEqual([false]);
          expect(activeProjects).toEqual(["bidchex-repos"]);

          // 2. Agent edits a file inside child repo bidchex-backend -> resolves to "bidchex-backend"
          yield* worker.handleDomainEvent({
            sequence: 1,
            eventId: "evt-1",
            threadId: openThreadId,
            occurredAt: "2026-12-14T02:01:00.000Z",
            type: "turn-item.updated",
            payload: {
              id: "item-1",
              runId: "run-1",
              nodeId: "node-1",
              ordinal: 1,
              status: "completed",
              createdAt: "2026-12-14T02:01:00.000Z",
              updatedAt: "2026-12-14T02:01:00.000Z",
              type: "file_change",
              fileName: "bidchex-backend/src/orders.ts",
            },
          } as unknown as Parameters<typeof worker.handleDomainEvent>[0]);

          expect(recorded).toHaveLength(2);
          expect(recorded[1]?.project).toBe("bidchex-backend");
          expect(recorded[1]?.source).toBe("file");
          expect(recorded[1]?.flush).toBe(false);
          expect(flushCalls).toEqual([false]);

          // 3. Next periodic tick remembers last active sub-repo ("bidchex-backend") on that open chat and flushes once!
          yield* worker.runPeriodicTick();
          expect(recorded).toHaveLength(3);
          expect(recorded[2]?.project).toBe("bidchex-backend");
          expect(recorded[2]?.source).toBe("active_chat");
          expect(recorded[2]?.flush).toBe(false);
          expect(flushCalls).toEqual([false, false]);
          expect(activeProjects).toEqual(["bidchex-backend"]);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});

describe("WakaTime project priority", () => {
  it("matches exact workspace names, wildcards, and suppresses lower-priority projects", () => {
    expect(matchesPriorityRule("bidchex-repos", ["bidchex-backend", "bidchex-repos"])).toBe(true);
    expect(matchesPriorityRule("bidchex-*", ["bidchex-frontend", null])).toBe(true);
    expect(matchesPriorityRule("bidchex-repos", ["harpia", "harpia"])).toBe(false);

    const evalWithBidchex = evaluateActivePriority(
      ["bidchex-repos", "harpia"],
      [
        { project: "bidchex-backend", workspaceProject: "bidchex-repos" },
        { project: "bidchex-frontend", workspaceProject: "bidchex-repos" },
        { project: "harpia", workspaceProject: "harpia" },
      ],
    );
    expect(evalWithBidchex.winningTier).toBe(0);
    expect(evalWithBidchex.activePriorityRule).toBe("bidchex-repos");
    expect(evalWithBidchex.activeProjects).toEqual(["bidchex-backend", "bidchex-frontend"]);
    expect(evalWithBidchex.suppressedProjects).toEqual(["harpia"]);

    // Once BidChex closes, Harpia becomes the active tier automatically.
    const evalAfterClose = evaluateActivePriority(
      ["bidchex-repos", "harpia"],
      [{ project: "harpia", workspaceProject: "harpia" }],
    );
    expect(evalAfterClose.winningTier).toBe(1);
    expect(evalAfterClose.activePriorityRule).toBe("harpia");
    expect(evalAfterClose.activeProjects).toEqual(["harpia"]);
    expect(evalAfterClose.suppressedProjects).toEqual([]);
  });

  it.effect(
    "suppresses lower-priority heartbeats in WakaTimeService while preserving sub-repo names and resuming automatically",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-wt-prio-" });
          const receivedHeartbeats: Array<Record<string, unknown>> = [];

          const server = yield* Effect.acquireRelease(
            Effect.callback<NodeHttp.Server>((resume) => {
              const srv = NodeHttp.createServer((req, res) => {
                const chunks: Array<Buffer> = [];
                req.on("data", (chunk: Buffer) => chunks.push(chunk));
                req.on("end", () => {
                  const body = Buffer.concat(chunks).toString("utf8");
                  const parsed = JSON.parse(body) as Array<Record<string, unknown>>;
                  receivedHeartbeats.push(...parsed);
                  res.writeHead(202, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      responses: parsed.map(() => [{ data: { id: "hb" } }, 201]),
                    }),
                  );
                });
              });
              srv.listen(0, "127.0.0.1", () => resume(Effect.succeed(srv)));
            }),
            (srv) => Effect.sync(() => srv.close()),
          );

          const addr = server.address();
          const port = typeof addr === "object" && addr !== null ? addr.port : 0;

          yield* Effect.gen(function* () {
            const service = yield* WakaTimeService.WakaTimeService;
            yield* service.updateConfig({
              enabled: true,
              apiUrl: `http://127.0.0.1:${port}/api/v1`,
              credential: "waka_test_key",
              priorityProjects: ["bidchex-repos"],
            });

            // Both bidchex-repos (sub-repos) and harpia are open simultaneously.
            yield* service.setActiveProjects([
              { project: "bidchex-backend", workspaceProject: "bidchex-repos" },
              { project: "bidchex-frontend", workspaceProject: "bidchex-repos" },
              { project: "harpia", workspaceProject: "harpia" },
            ]);

            // 1. Sub-repos inside bidchex-repos are sent with their real repo names.
            yield* service.recordHeartbeat({
              entity: "/repos/bidchex-repos/bidchex-backend/src/a.ts",
              project: "bidchex-backend",
              workspaceProject: "bidchex-repos",
              source: "file",
              isWrite: true,
            });
            yield* service.recordHeartbeat({
              entity: "/repos/bidchex-repos/bidchex-frontend/src/b.ts",
              project: "bidchex-frontend",
              workspaceProject: "bidchex-repos",
              source: "file",
              isWrite: true,
            });

            // 2. Harpia agent & active_chat heartbeats are suppressed while bidchex-repos is open.
            yield* service.recordHeartbeat({
              entity: "/repos/harpia/apps/server/src/ws.ts",
              project: "harpia",
              workspaceProject: "harpia",
              source: "agent",
              isWrite: true,
            });
            yield* service.recordHeartbeat({
              entity: "/repos/harpia/apps/web/src/App.tsx",
              project: "harpia",
              workspaceProject: "harpia",
              source: "active_chat",
              isWrite: false,
            });

            expect(receivedHeartbeats.map((hb) => hb.project)).toEqual([
              "bidchex-backend",
              "bidchex-frontend",
            ]);

            const lockedSnapshot = yield* service.getSnapshot();
            expect(lockedSnapshot.status.activePriorityRule).toBe("bidchex-repos");
            expect(lockedSnapshot.status.activeProjects).toEqual([
              "bidchex-backend",
              "bidchex-frontend",
            ]);
            expect(lockedSnapshot.status.suppressedProjects).toEqual(["harpia"]);

            // 3. Manual test heartbeat always works regardless of priority lock.
            yield* service.recordHeartbeat({
              entity: "/repos/harpia/test.ts",
              project: "harpia",
              workspaceProject: "harpia",
              source: "manual",
              isWrite: true,
            });
            expect(receivedHeartbeats.map((hb) => hb.project)).toEqual([
              "bidchex-backend",
              "bidchex-frontend",
              "harpia",
            ]);

            // 4. Once bidchex-repos chats are settled, harpia resumes automatically.
            yield* service.setActiveProjects([{ project: "harpia", workspaceProject: "harpia" }]);
            yield* service.recordHeartbeat({
              entity: "/repos/harpia/apps/server/src/ws.ts",
              project: "harpia",
              workspaceProject: "harpia",
              source: "agent",
              isWrite: true,
            });
            expect(receivedHeartbeats.map((hb) => hb.project)).toEqual([
              "bidchex-backend",
              "bidchex-frontend",
              "harpia",
              "harpia",
            ]);
          }).pipe(Effect.provide(makeTestLayer(baseDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
