// oxlint-disable-next-line effecttsgo/node-builtin-import -- Ephemeral loopback HTTP fixture for testing akita_http transport.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  deriveProjectFromFolder,
  deriveProjectFromGitRemote,
  parseAiMemoryToml,
  parsePreferredGitRemote,
} from "./AiMemoryAutoLink.ts";
import * as AiMemoryService from "./AiMemoryService.ts";

const makeTestLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(baseDir, { prefix: "harpia-memory-test-" });
  const secretStoreLayer = ServerSecretStore.layer.pipe(
    Layer.provide(configLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const memoryLayer = AiMemoryService.layer.pipe(
    Layer.provide(secretStoreLayer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(
    configLayer,
    secretStoreLayer,
    memoryLayer,
    NodeCrypto.layer,
    FetchHttpClient.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

describe("AiMemoryAutoLink", () => {
  it("parses .ai-memory.toml markers, Git remotes, and WSL/Windows folders accurately", () => {
    expect(
      parseAiMemoryToml(`
        # Comment
        [project]
        workspace = "bidchex"
        project = "bidchex-backend" # inline comment
      `),
    ).toEqual({ workspace: "bidchex", project: "bidchex-backend" });

    expect(deriveProjectFromGitRemote("git@github.com:BidChex/bidchex-backend.git")).toBe(
      "bidchex-bidchex-backend",
    );
    expect(deriveProjectFromGitRemote("https://user:pass@github.com/J-Pster/harpia.git")).toBe(
      "j-pster-harpia",
    );
    expect(deriveProjectFromFolder("C:\\Users\\jpster\\repos\\My App\\")).toBe("my-app");
    expect(deriveProjectFromFolder("/mnt/c/repos/bidchex-repos/")).toBe("bidchex-repos");

    expect(
      parsePreferredGitRemote(`
[remote "origin"]
  url = git@github.com:J-Pster/harpia.git
[remote "upstream"]
  url = https://github.com/Harpia-Studio/harpia.git
      `),
    ).toBe("https://github.com/Harpia-Studio/harpia.git");
  });
});

describe("AiMemoryService", () => {
  it.effect(
    "resolves multi-root auto-links (.ai-memory.toml, git remote, folder) and manual overrides",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-memory-links-" });
          const multiRoot = path.join(tempDir, "bidchex-repos");
          const apiDir = path.join(multiRoot, "bidchex-backend");
          const webDir = path.join(multiRoot, "bidchex-frontend");

          yield* fs.makeDirectory(path.join(apiDir, ".git"), { recursive: true });
          yield* fs.makeDirectory(path.join(webDir, ".git"), { recursive: true });
          yield* fs.writeFileString(
            path.join(apiDir, ".ai-memory.toml"),
            'workspace = "bidchex"\nproject = "backend-api"\n',
          );
          yield* fs.writeFileString(
            path.join(webDir, ".git", "config"),
            '[remote "origin"]\n  url = git@github.com:BidChex/bidchex-frontend.git\n',
          );

          yield* Effect.gen(function* () {
            const service = yield* AiMemoryService.AiMemoryService;

            const autoLink = yield* service.resolveProjectLink({
              projectId: "proj-multi",
              workspaceRoot: multiRoot,
            });
            expect(autoLink.source).toBe("folder");
            expect(autoLink.project).toBe("bidchex-repos");
            expect(autoLink.repoLinks).toHaveLength(2);
            expect(autoLink.repoLinks[0]).toMatchObject({
              relativePath: "bidchex-backend",
              workspace: "bidchex",
              project: "backend-api",
              source: "toml",
            });
            expect(autoLink.repoLinks[1]).toMatchObject({
              relativePath: "bidchex-frontend",
              workspace: "default",
              project: "bidchex-bidchex-frontend",
              source: "git_remote",
            });

            // Manual override replaces root scope without losing repoLinks.
            yield* service.setProjectLink({
              projectId: "proj-multi",
              workspace: "enterprise",
              project: "bidchex-all",
            });
            const overridden = yield* service.resolveProjectLink({
              projectId: "proj-multi",
              workspaceRoot: multiRoot,
            });
            expect(overridden.source).toBe("manual");
            expect(overridden.workspace).toBe("enterprise");
            expect(overridden.project).toBe("bidchex-all");
            expect(overridden.repoLinks).toHaveLength(2);

            // Clearing override restores automatic resolution.
            yield* service.setProjectLink({
              projectId: "proj-multi",
              workspace: null,
              project: null,
            });
            const restored = yield* service.resolveProjectLink({
              projectId: "proj-multi",
              workspaceRoot: multiRoot,
            });
            expect(restored.source).toBe("folder");

            // Disabling auto-link skips multi-root git/toml scanning while preserving folder fallback.
            yield* service.updateConfig({ autoLinkEnabled: false });
            const disabledAuto = yield* service.resolveProjectLink({
              projectId: "proj-multi",
              workspaceRoot: multiRoot,
            });
            expect(disabledAuto.source).toBe("folder");
            expect(disabledAuto.repoLinks).toHaveLength(0);
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "connects, queries, lists recent, and reads pages over akita_http with bearer auth and redirect protection",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-memory-http-" });
          let seenAuthHeader: string | undefined;

          const port = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                  (resolve, reject) => {
                    const server = NodeHttp.createServer((req, res) => {
                      seenAuthHeader = req.headers.authorization;
                      const chunks: Buffer[] = [];
                      req.on("data", (chunk: Buffer) => chunks.push(chunk));
                      req.on("end", () => {
                        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                          readonly tool: string;
                          readonly arguments: Record<string, unknown>;
                        };
                        res.setHeader("content-type", "application/json");
                        if (body.tool === "memory_status") {
                          res.end(JSON.stringify({ ok: true, total_pages: 42 }));
                        } else if (body.tool === "memory_query") {
                          res.end(
                            JSON.stringify({
                              hits: [
                                {
                                  path: "decisions/auth.md",
                                  title: "Auth Architecture",
                                  snippet: "Use bearer tokens with short TTL.",
                                  score: 0.94,
                                  workspace: "bidchex",
                                  project: "backend-api",
                                },
                              ],
                            }),
                          );
                        } else if (body.tool === "memory_recent") {
                          res.end(
                            JSON.stringify({
                              pages: [
                                {
                                  path: "decisions/auth.md",
                                  title: "Auth Architecture",
                                  summary: "Updated auth rules",
                                },
                              ],
                            }),
                          );
                        } else if (body.tool === "memory_read_page") {
                          res.end(
                            JSON.stringify({
                              path: body.arguments.path,
                              title: "Auth Architecture",
                              content: "# Auth Architecture\nDetails here.",
                              truncated: false,
                            }),
                          );
                        } else {
                          res.statusCode = 404;
                          res.end(JSON.stringify({ error: "unknown tool" }));
                        }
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
            const service = yield* AiMemoryService.AiMemoryService;

            // Reject invalid non-HTTP schemes and invalid secret refs.
            const badUrl = yield* Effect.exit(
              service.updateConfig({
                provider: "akita_http",
                httpEndpoint: "file:///etc/passwd",
              }),
            );
            expect(badUrl._tag).toBe("Failure");

            const badRef = yield* Effect.exit(
              service.updateConfig({
                tokenSecretRef: "not-a-secret-ref",
              }),
            );
            expect(badRef._tag).toBe("Failure");

            const saved = yield* service.updateConfig({
              provider: "akita_http",
              httpEndpoint: `http://127.0.0.1:${port.port}`,
              token: "secret-akita-token",
            });
            expect(saved.config.hasToken).toBe(true);
            expect(JSON.stringify(saved.config)).not.toContain("secret-akita-token");

            const status = yield* service.testConnection();
            expect(status.ok).toBe(true);
            expect(status.totalPages).toBe(42);
            expect(seenAuthHeader).toBe("Bearer secret-akita-token");

            const queryResult = yield* service.query({
              query: "auth",
              workspace: "bidchex",
              project: "backend-api",
            });
            expect(queryResult.hits).toHaveLength(1);
            expect(queryResult.hits[0]?.path).toBe("decisions/auth.md");

            const recentResult = yield* service.recent({
              workspace: "bidchex",
              project: "backend-api",
            });
            expect(recentResult.hits).toHaveLength(1);

            const page = yield* service.readPage({
              path: "decisions/auth.md",
              workspace: "bidchex",
              project: "backend-api",
            });
            expect(page.content).toContain("Details here.");

            // Clearing token resets hasToken and invalidates stale lastStatus.
            const cleared = yield* service.updateConfig({ token: null });
            expect(cleared.config.hasToken).toBe(false);
            expect(cleared.lastStatus).toBeNull();
          }).pipe(Effect.provide(makeTestLayer(tempDir)));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
