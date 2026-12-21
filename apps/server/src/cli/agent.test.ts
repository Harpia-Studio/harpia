import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { runCliCommand } from "../binMain.ts";
import { AcpMcpBridgeError, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  resolveAgentAuth,
  resolvePassthroughSpawnSpec,
  runAgentCli,
  type ResolvedAgentAuth,
} from "./agent.ts";

interface RecordedCall {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

function createHarness(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly responder?: (
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, AcpMcpBridgeError>;
}) {
  const stdoutChunks: Array<string> = [];
  const stderrChunks: Array<string> = [];
  const calls: Array<RecordedCall> = [];
  const seenAuth: Array<ResolvedAgentAuth> = [];

  const env = options?.env ?? {
    HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
    HARPIA_AGENT_TOKEN: "agent-secret-token",
  };

  const responder =
    options?.responder ??
    ((tool, args) =>
      Effect.succeed({
        structuredContent: { ok: true, tool, args },
      }));

  const run = async (args: ReadonlyArray<string>) => {
    const exitCode = await runAgentCli(args, {
      env,
      readStdin: async () => options?.stdin ?? "",
      stdout: {
        write: (chunk: string) => {
          stdoutChunks.push(chunk);
        },
      },
      stderr: {
        write: (chunk: string) => {
          stderrChunks.push(chunk);
        },
      },
      withSession: (auth, use) => {
        seenAuth.push(auth);
        const session: McpToolSession = {
          call: (tool, toolArgs) => {
            calls.push({ tool, args: toolArgs });
            return responder(tool, toolArgs);
          },
        };
        return use(session);
      },
    });
    return {
      exitCode,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      calls,
      seenAuth,
    };
  };

  return { run };
}

describe("harpia-agent CLI", () => {
  describe("auth resolution", () => {
    it("prefers HARPIA_AGENT_TOKEN over HARPIA_ACP_MCP_AUTHORIZATION and normalizes Bearer prefix", () => {
      const resolved = resolveAgentAuth({
        HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:4000/mcp",
        HARPIA_AGENT_TOKEN: "raw-cli-token",
        HARPIA_ACP_MCP_ENDPOINT: "http://127.0.0.1:5000/mcp",
        HARPIA_ACP_MCP_AUTHORIZATION: "Bearer acp-token",
      });

      expect(resolved).toEqual({
        endpoint: "http://127.0.0.1:4000/mcp",
        authorization: "Bearer raw-cli-token",
        tokenSource: "HARPIA_AGENT_TOKEN",
      });
    });

    it("preserves an existing Bearer prefix on HARPIA_AGENT_TOKEN", () => {
      const resolved = resolveAgentAuth({
        HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:4000/mcp",
        HARPIA_AGENT_TOKEN: "Bearer already-prefixed",
      });

      expect(resolved).toEqual({
        endpoint: "http://127.0.0.1:4000/mcp",
        authorization: "Bearer already-prefixed",
        tokenSource: "HARPIA_AGENT_TOKEN",
      });
    });

    it("falls back to HARPIA_ACP_MCP_ENDPOINT and HARPIA_ACP_MCP_AUTHORIZATION when HARPIA_AGENT_* is absent", () => {
      const resolved = resolveAgentAuth({
        HARPIA_ACP_MCP_ENDPOINT: "http://127.0.0.1:5000/mcp",
        HARPIA_ACP_MCP_AUTHORIZATION: "Bearer acp-fallback",
      });

      expect(resolved).toEqual({
        endpoint: "http://127.0.0.1:5000/mcp",
        authorization: "Bearer acp-fallback",
        tokenSource: "HARPIA_ACP_MCP_AUTHORIZATION",
      });
    });

    it("returns an error when credentials are missing and never falls back to WS/RPC", async () => {
      const harness = createHarness({ env: {} });
      const result = await harness.run(["whoami"]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("HARPIA_AGENT_ENDPOINT");
      expect(result.stderr).toContain("HARPIA_AGENT_TOKEN");
      expect(result.calls).toEqual([]);
    });
  });

  describe("spoofing flag rejection", () => {
    it.each([
      ["--from-thread", "thread-spoof"],
      ["--from-thread=thread-spoof"],
      ["--sender-thread", "thread-spoof"],
      ["--sender", "thread-spoof"],
      ["--sender-thread-id=thread-spoof"],
    ])("rejects caller-spoofing flag %s with exit code 2", async (...extraArgs) => {
      const harness = createHarness();
      const result = await harness.run(["sessions", "send", "thread-b", "hello", ...extraArgs]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("server-verified");
      expect(result.calls).toEqual([]);
    });
  });

  describe("help and formatting", () => {
    it("prints usage on --help without requiring credentials", async () => {
      const harness = createHarness({ env: {} });
      const result = await harness.run(["--help"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Usage: harpia-agent");
      expect(result.stdout).toContain("sessions send");
      expect(result.stdout).toContain("delegate");
      expect(result.calls).toEqual([]);
    });

    it("supports --pretty JSON formatting", async () => {
      const harness = createHarness();
      const result = await harness.run(["task", "status", "task-1", "--pretty"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('\n  "ok": true');
    });
  });

  describe("subcommand routing", () => {
    it("routes whoami to orchestrator_capabilities and summarizes thread, endpoint, tokenSource, providers, and features", async () => {
      const harness = createHarness({
        responder: () =>
          Effect.succeed({
            structuredContent: {
              parentThreadId: "thread-self-1",
              inheritedProviderInstanceId: "antigravity",
              inheritedModel: "gemini-2.5-pro",
              runtimeMode: "full-access",
              interactionMode: "default",
              providers: [
                {
                  providerInstanceId: "claudeAgent",
                  driverKind: "claudeAgent",
                  displayName: "Claude",
                  models: [{ id: "claude-sonnet-4-5" }],
                  omittedModels: 2,
                  canRunChildTask: true,
                  canRunCrossProviderChildTask: true,
                },
              ],
              features: {
                appOwnedSubagents: true,
                threadManagement: true,
              },
            },
          }),
      });

      const result = await harness.run(["whoami"]);
      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([{ tool: "orchestrator_capabilities", args: {} }]);
      expect(JSON.parse(result.stdout)).toEqual({
        threadId: "thread-self-1",
        endpoint: "http://127.0.0.1:3773/mcp",
        tokenSource: "HARPIA_AGENT_TOKEN",
        inheritedProviderInstanceId: "antigravity",
        inheritedModel: "gemini-2.5-pro",
        runtimeMode: "full-access",
        interactionMode: "default",
        providers: [
          {
            providerInstanceId: "claudeAgent",
            driverKind: "claudeAgent",
            displayName: "Claude",
            modelCount: 3,
            canRunChildTask: true,
            canRunCrossProviderChildTask: true,
          },
        ],
        features: {
          appOwnedSubagents: true,
          threadManagement: true,
        },
      });
    });

    it("routes sessions list to harpia_thread_list with filters", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "list",
        "--all-projects",
        "--status",
        "running,idle",
        "--title",
        "backend",
        "--limit",
        "15",
        "--include-subagents",
        "--environment",
        "env-remote",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_list",
          args: {
            allProjects: true,
            statuses: ["running", "idle"],
            titleContains: "backend",
            limit: 15,
            includeSubagents: true,
            environmentId: "env-remote",
          },
        },
      ]);
    });

    it("routes sessions list --query to harpia_thread_search", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "list",
        "--project",
        "proj-1",
        "--query",
        "auth middleware",
        "--limit",
        "5",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_search",
          args: {
            query: "auth middleware",
            projectId: "proj-1",
            limit: 5,
          },
        },
      ]);
    });

    it("rejects combining --project and --all-projects on sessions list", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "list",
        "--project",
        "proj-1",
        "--all-projects",
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Cannot combine --project and --all-projects");
    });

    it("rejects combining --all-projects and --query on sessions list", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "list",
        "--all-projects",
        "--query",
        "auth middleware",
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Cannot combine --all-projects and --query");
      expect(result.calls).toEqual([]);
    });

    it("routes sessions read to harpia_thread_read", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "read",
        "thread-42",
        "--limit",
        "25",
        "--view",
        "activity",
        "--environment",
        "env-1",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_read",
          args: {
            threadId: "thread-42",
            limit: 25,
            view: "activity",
            environmentId: "env-1",
          },
        },
      ]);
    });

    it("routes sessions send without --wait to harpia_thread_send", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "send",
        "thread-target",
        "Please check the API response.",
        "--mode",
        "steer",
        "--environment",
        "env-2",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_send",
          args: {
            threadId: "thread-target",
            message: "Please check the API response.",
            mode: "steer",
            environmentId: "env-2",
          },
        },
      ]);
    });

    it("routes sessions send --wait to harpia_thread_send followed by harpia_thread_wait", async () => {
      const harness = createHarness({
        responder: (tool) =>
          tool === "harpia_thread_send"
            ? Effect.succeed({
                structuredContent: {
                  threadId: "thread-target",
                  runId: "run-99",
                  delivery: "started",
                },
              })
            : Effect.succeed({
                structuredContent: {
                  threadId: "thread-target",
                  runId: "run-99",
                  status: "completed",
                  timedOut: false,
                },
              }),
      });

      const result = await harness.run([
        "sessions",
        "send",
        "thread-target",
        "Run the tests.",
        "--wait",
        "--timeout",
        "20",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_send",
          args: {
            threadId: "thread-target",
            message: "Run the tests.",
          },
        },
        {
          tool: "harpia_thread_wait",
          args: {
            threadId: "thread-target",
            runId: "run-99",
            timeoutMs: 20_000,
          },
        },
      ]);
      expect(JSON.parse(result.stdout)).toEqual({
        send: { threadId: "thread-target", runId: "run-99", delivery: "started" },
        wait: { threadId: "thread-target", runId: "run-99", status: "completed", timedOut: false },
      });
    });

    it("routes sessions wait to harpia_thread_wait with seconds converted to ms", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "wait",
        "thread-7",
        "--timeout",
        "30",
        "--environment",
        "env-1",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_wait",
          args: {
            threadId: "thread-7",
            timeoutMs: 30_000,
            environmentId: "env-1",
          },
        },
      ]);
    });

    it("routes sessions launch to harpia_thread_launch with modelSelection and worktree", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "launch",
        "--project",
        "proj-api",
        "Investigate the flaky auth test.",
        "--title",
        "Auth test investigation",
        "--provider",
        "claudeAgent",
        "--model",
        "claude-sonnet-4-5",
        "--worktree",
        "fix/flaky-auth",
        "--environment",
        "env-1",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_launch",
          args: {
            projectId: "proj-api",
            title: "Auth test investigation",
            message: "Investigate the flaky auth test.",
            modelSelection: {
              instanceId: "claudeAgent",
              model: "claude-sonnet-4-5",
            },
            workspaceStrategy: {
              type: "worktree",
              branch: "fix/flaky-auth",
            },
            environmentId: "env-1",
          },
        },
      ]);
    });

    it("derives title and sets generateTitle when sessions launch omits --title", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "sessions",
        "launch",
        "--project",
        "proj-api",
        "Check migration drift",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_launch",
          args: {
            projectId: "proj-api",
            title: "Check migration drift",
            generateTitle: true,
            message: "Check migration drift",
          },
        },
      ]);
    });

    it("routes models to orchestrator_capabilities", async () => {
      const harness = createHarness();
      const result = await harness.run([
        "models",
        "--environment",
        "env-2",
        "--search",
        "sonnet",
        "--refresh",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "orchestrator_capabilities",
          args: {
            environmentId: "env-2",
            search: "sonnet",
            refresh: true,
          },
        },
      ]);
    });

    it("routes delegate with known driverKind vs custom providerInstanceId", async () => {
      const driverHarness = createHarness();
      const driverResult = await driverHarness.run([
        "delegate",
        "Audit the SQL queries.",
        "--provider",
        "claudeAgent",
        "--model",
        "claude-sonnet-4-5",
        "--role",
        "review",
        "--title",
        "SQL audit",
        "--isolation",
        "worktree",
        "--wait",
        "--timeout",
        "35",
        "--environment",
        "env-1",
      ]);

      expect(driverResult.exitCode).toBe(0);
      expect(driverResult.calls).toEqual([
        {
          tool: "delegate_task",
          args: {
            task: "Audit the SQL queries.",
            target: {
              driverKind: "claudeAgent",
              model: "claude-sonnet-4-5",
              environmentId: "env-1",
            },
            role: "review",
            title: "SQL audit",
            isolation: "worktree",
            mode: "wait",
            timeoutMs: 35_000,
          },
        },
      ]);

      const instanceHarness = createHarness();
      const instanceResult = await instanceHarness.run([
        "delegate",
        "Run build.",
        "--provider",
        "claude-work-profile",
      ]);

      expect(instanceResult.exitCode).toBe(0);
      expect(instanceResult.calls).toEqual([
        {
          tool: "delegate_task",
          args: {
            task: "Run build.",
            target: {
              providerInstanceId: "claude-work-profile",
            },
          },
        },
      ]);
    });

    it("routes task status and task cancel", async () => {
      const statusHarness = createHarness();
      const statusResult = await statusHarness.run(["task", "status", "node-123"]);
      expect(statusResult.exitCode).toBe(0);
      expect(statusResult.calls).toEqual([{ tool: "task_status", args: { taskId: "node-123" } }]);

      const cancelHarness = createHarness();
      const cancelResult = await cancelHarness.run([
        "task",
        "cancel",
        "node-123",
        "--reason",
        "Superseded by new plan",
      ]);
      expect(cancelResult.exitCode).toBe(0);
      expect(cancelResult.calls).toEqual([
        {
          tool: "task_cancel",
          args: { taskId: "node-123", reason: "Superseded by new plan" },
        },
      ]);
    });

    it("routes raw and deduplicates structuredContent text", async () => {
      const structuredContent = { taskId: "task-9", status: "running" };
      const harness = createHarness({
        responder: () =>
          Effect.succeed({
            structuredContent,
            content: [
              { type: "text", text: JSON.stringify(structuredContent) },
              { type: "text", text: "Extra note" },
            ],
          }),
      });

      const result = await harness.run(["raw", "task_status", '{"taskId":"task-9"}']);
      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([{ tool: "task_status", args: { taskId: "task-9" } }]);
      expect(JSON.parse(result.stdout)).toEqual({
        structuredContent,
        content: [{ type: "text", text: "Extra note" }],
      });
    });
  });

  describe("stdin - support", () => {
    it("reads message from stdin for sessions send -", async () => {
      const harness = createHarness({ stdin: "Hello from stdin\nwith two lines\n" });
      const result = await harness.run(["sessions", "send", "thread-1", "-"]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_send",
          args: {
            threadId: "thread-1",
            message: "Hello from stdin\nwith two lines",
          },
        },
      ]);
    });

    it("reads task from stdin for delegate -", async () => {
      const harness = createHarness({ stdin: "Refactor the parser\n" });
      const result = await harness.run(["delegate", "-", "--role", "implementation"]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "delegate_task",
          args: {
            task: "Refactor the parser",
            role: "implementation",
          },
        },
      ]);
    });

    it("reads JSON arguments from stdin for raw <tool> -", async () => {
      const harness = createHarness({ stdin: '{"allProjects":true,"limit":3}\n' });
      const result = await harness.run(["raw", "harpia_thread_list", "-"]);

      expect(result.exitCode).toBe(0);
      expect(result.calls).toEqual([
        {
          tool: "harpia_thread_list",
          args: { allProjects: true, limit: 3 },
        },
      ]);
    });
  });

  describe("error handling", () => {
    it("reports MCP isError results cleanly on stderr with exit code 1", async () => {
      const harness = createHarness({
        responder: () =>
          Effect.succeed({
            isError: true,
            content: [
              { type: "text", text: JSON.stringify({ message: "Self-send is not allowed." }) },
            ],
          }),
      });

      const result = await harness.run(["sessions", "send", "thread-self", "ping"]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe("Self-send is not allowed.");
    });

    it("reports missing tools cleanly on stderr with exit code 1", async () => {
      const harness = createHarness({
        responder: () =>
          Effect.fail(
            new AcpMcpBridgeError({
              message: "Harpia MCP tools/call failed",
              rpcError: { code: -32602, message: "Tool 'harpia_vault_get' not found" },
            }),
          ),
      });

      const result = await harness.run(["raw", "harpia_vault_get", "{}"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Tool 'harpia_vault_get' is not available on this session.");
    });
  });

  describe("binMain fast-path dispatch", () => {
    it("dispatches `agent` directly through binMain without loading binCli", async () => {
      const originalArgv = process.argv;
      const originalEnv = process.env;
      const originalExitCode = process.exitCode;
      using _restore = {
        [Symbol.dispose]: () => {
          process.argv = originalArgv;
          process.env = originalEnv;
          process.exitCode = originalExitCode;
        },
      };

      process.argv = ["node", "bin.ts", "agent", "task", "status", "task-fast-1"];
      process.env = {
        ...originalEnv,
        HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
        HARPIA_AGENT_TOKEN: "cli-fast-token",
      };
      process.exitCode = undefined;

      const sentAuthHeaders: Array<string | null> = [];
      using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        const headers = new Headers(init?.headers);
        sentAuthHeaders.push(headers.get("authorization"));
        const payload = JSON.parse(String(init?.body)) as { id?: string; method: string };
        if (payload.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return Response.json(
          {
            jsonrpc: "2.0",
            id: payload.id,
            result:
              payload.method === "initialize"
                ? { protocolVersion: "2025-06-18" }
                : { structuredContent: { taskId: "task-fast-1", status: "completed" } },
          },
          { headers: { "mcp-session-id": "sess-fast-1" } },
        );
      });
      const written: Array<string> = [];
      using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });

      await runCliCommand();

      expect(process.exitCode).toBeUndefined();
      expect(sentAuthHeaders.every((header) => header === "Bearer cli-fast-token")).toBe(true);
      expect(JSON.parse(written.join(""))).toEqual({
        taskId: "task-fast-1",
        status: "completed",
      });
    });
  });

  describe("vault-shim routing and deterministic guards", () => {
    it("transparently proxies single-profile vault CLIs with raw stdout/stderr, exact exitCode, and --help passthrough", async () => {
      const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
      let stdoutText = "";
      let stderrText = "";

      const exitCode = await runAgentCli(
        ["vault-shim", "--binary", "aws", "--shim-dir", "/tmp/shims", "--", "sts", "--help"],
        {
          env: {
            PATH: "/tmp/shims:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
          },
          cwd: "/workspace/app",
          stdout: { write: (chunk) => (stdoutText += chunk) },
          stderr: { write: (chunk) => (stderrText += chunk) },
          withSession: (_auth, use) =>
            use({
              call: (tool, args) => {
                calls.push({ tool, args });
                if (tool === "harpia_vault_status") {
                  return Effect.succeed({
                    structuredContent: {
                      cliProfiles: [{ name: "bidchex-aws", binary: "aws", provider: "aws" }],
                    },
                  });
                }
                return Effect.succeed({
                  structuredContent: {
                    exitCode: 0,
                    stdout: '{"Account":"123456789012"}\n',
                    stderr: "notice\n",
                    timedOut: false,
                    redactedCount: 0,
                  },
                });
              },
            }),
        },
      );

      expect(exitCode).toBe(0);
      expect(stdoutText).toBe('{"Account":"123456789012"}\n');
      expect(stderrText).toBe("notice\n");
      expect(calls).toEqual([
        { tool: "harpia_vault_status", args: {} },
        {
          tool: "harpia_vault_run_cli",
          args: {
            profileName: "bidchex-aws",
            args: ["sts", "--help"],
            cwd: "/workspace/app",
            waitForSso: true,
          },
        },
      ]);
    });

    it("blocks deterministically with exit 2 when multiple vault profiles match the binary, unless HARPIA_VAULT_PROFILE selects one", async () => {
      let stderrText = "";
      const multiStatus = {
        structuredContent: {
          cliProfiles: [
            { name: "aws-prod", binary: "aws", provider: "aws" },
            { name: "aws-staging", binary: "aws", provider: "aws" },
          ],
        },
      };

      const ambiguousCode = await runAgentCli(
        ["vault-shim", "--binary", "aws", "--shim-dir", "/tmp/shims", "--", "s3", "ls"],
        {
          env: {
            PATH: "/tmp/shims:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
          },
          stdout: { write: () => {} },
          stderr: { write: (chunk) => (stderrText += chunk) },
          withSession: (_auth, use) =>
            use({
              call: () => Effect.succeed(multiStatus),
            }),
        },
      );

      expect(ambiguousCode).toBe(2);
      expect(stderrText).toContain("multiple profiles match 'aws'");
      expect(stderrText).toContain("aws-prod, aws-staging");
      expect(stderrText).toContain("harpia_vault_run_cli");

      const selectedCalls: Array<Record<string, unknown>> = [];
      const selectedCode = await runAgentCli(
        ["vault-shim", "--binary", "aws", "--shim-dir", "/tmp/shims", "--", "s3", "ls"],
        {
          env: {
            PATH: "/tmp/shims:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
            HARPIA_VAULT_PROFILE: "aws-staging",
          },
          cwd: "/workspace/app",
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          withSession: (_auth, use) =>
            use({
              call: (tool, args) => {
                if (tool === "harpia_vault_status") return Effect.succeed(multiStatus);
                selectedCalls.push(args);
                return Effect.succeed({
                  structuredContent: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
                });
              },
            }),
        },
      );
      expect(selectedCode).toBe(0);
      expect(selectedCalls).toEqual([
        {
          profileName: "aws-staging",
          args: ["s3", "ls"],
          cwd: "/workspace/app",
          waitForSso: true,
        },
      ]);
    });

    it("passes through with shimDir stripped from PATH when no profile matches or outside an agent session", async () => {
      const passthroughCalls: Array<{
        binary: string;
        args: ReadonlyArray<string>;
        path: string | undefined;
      }> = [];

      const zeroProfileCode = await runAgentCli(
        ["vault-shim", "--binary", "gh", "--shim-dir", "/tmp/shims", "--", "pr", "list"],
        {
          env: {
            PATH: "/tmp/shims:/usr/local/bin:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
          },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          withSession: (_auth, use) =>
            use({
              call: () => Effect.succeed({ structuredContent: { cliProfiles: [] } }),
            }),
          passthrough: async (input) => {
            passthroughCalls.push({ binary: input.binary, args: input.args, path: input.env.PATH });
            return 0;
          },
        },
      );

      expect(zeroProfileCode).toBe(0);
      expect(passthroughCalls).toEqual([
        { binary: "gh", args: ["pr", "list"], path: "/usr/local/bin:/usr/bin" },
      ]);
    });

    it("fails closed without passthrough when harpia_vault_run_cli rejects with approval_required", async () => {
      let passthroughCalled = false;
      let stderrText = "";

      const exitCode = await runAgentCli(
        [
          "vault-shim",
          "--binary",
          "aws",
          "--shim-dir",
          "/tmp/shims",
          "--",
          "sts",
          "get-caller-identity",
        ],
        {
          env: {
            PATH: "/tmp/shims:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
          },
          stdout: { write: () => {} },
          stderr: { write: (chunk) => (stderrText += chunk) },
          withSession: (_auth, use) =>
            use({
              call: (tool) => {
                if (tool === "harpia_vault_status") {
                  return Effect.succeed({
                    structuredContent: {
                      cliProfiles: [{ name: "aws-prod", binary: "aws", provider: "aws" }],
                    },
                  });
                }
                return Effect.succeed({
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        _tag: "VaultOperationError",
                        code: "approval_required",
                        detail: "harpia_vault_run_cli requires Full access mode on this thread.",
                      }),
                    },
                  ],
                });
              },
            }),
          passthrough: async () => {
            passthroughCalled = true;
            return 0;
          },
        },
      );

      expect(exitCode).toBe(1);
      expect(passthroughCalled).toBe(false);
      expect(stderrText).toContain("harpia_vault_run_cli requires Full access mode");
    });

    it("normalizes mixed .cmd/.bat/.exe and bare binary names for both single-profile routing and multi-profile ambiguity blocking", async () => {
      const routedCalls: Array<Record<string, unknown>> = [];
      const singleCode = await runAgentCli(
        ["vault-shim", "--binary", "az.cmd", "--shim-dir", "/tmp/shims", "--", "account", "show"],
        {
          env: {
            PATH: "/tmp/shims:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
          },
          cwd: "/workspace/app",
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          withSession: (_auth, use) =>
            use({
              call: (tool, args) => {
                if (tool === "harpia_vault_status") {
                  return Effect.succeed({
                    structuredContent: {
                      cliProfiles: [{ name: "azure-dev", binary: "az", provider: "azure" }],
                    },
                  });
                }
                routedCalls.push(args);
                return Effect.succeed({
                  structuredContent: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
                });
              },
            }),
        },
      );
      expect(singleCode).toBe(0);
      expect(routedCalls).toEqual([
        {
          profileName: "azure-dev",
          args: ["account", "show"],
          cwd: "/workspace/app",
          waitForSso: true,
        },
      ]);

      let stderrText = "";
      let passthroughCalled = false;
      const ambiguousCode = await runAgentCli(
        ["vault-shim", "--binary", "az.cmd", "--shim-dir", "/tmp/shims", "--", "account", "show"],
        {
          env: {
            PATH: "/tmp/shims:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
          },
          stdout: { write: () => {} },
          stderr: { write: (chunk) => (stderrText += chunk) },
          withSession: (_auth, use) =>
            use({
              call: () =>
                Effect.succeed({
                  structuredContent: {
                    cliProfiles: [
                      { name: "azure-cmd", binary: "C:\\Tools\\az.CMD", provider: "azure" },
                      { name: "azure-bat", binary: "az.bat", provider: "azure" },
                      { name: "azure-bare", binary: "az", provider: "azure" },
                    ],
                  },
                }),
            }),
          passthrough: async () => {
            passthroughCalled = true;
            return 0;
          },
        },
      );
      expect(ambiguousCode).toBe(2);
      expect(passthroughCalled).toBe(false);
      expect(stderrText).toContain("multiple profiles match 'az.cmd'");
      expect(stderrText).toContain("azure-cmd, azure-bat, azure-bare");
    });

    it("resolves Windows passthrough targets via PATH/PATHEXT, falls back to stem, and wraps .cmd/.bat with ComSpec", () => {
      const files = new Set<string>([
        "C:\\Program Files\\Azure CLI\\az.cmd",
        "C:\\Tools\\gcloud.bat",
        "C:\\Tools\\gh.exe",
      ]);
      const isFile = (filePath: string) => files.has(filePath);
      const env = {
        Path: "C:\\Program Files\\Azure CLI;C:\\Tools",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      };

      const bareCmd = resolvePassthroughSpawnSpec({
        binary: "az",
        args: ["account", "show", "--query", "a & %PATH%"],
        env,
        platform: "win32",
        isFile,
      });
      expect(bareCmd).toEqual({
        command: "C:\\Windows\\System32\\cmd.exe",
        args: [
          "/d",
          "/s",
          "/c",
          `"${[
            String.raw`C:\Program^ Files\Azure^ CLI\az.cmd`,
            String.raw`^"account^"`,
            String.raw`^"show^"`,
            String.raw`^"--query^"`,
            String.raw`^"a^ ^&^ ^%PATH^%^"`,
          ].join(" ")}"`,
        ],
        shell: false,
        windowsVerbatimArguments: true,
      });

      const batTarget = resolvePassthroughSpawnSpec({
        binary: "gcloud.bat",
        args: ["info"],
        env,
        platform: "win32",
        isFile,
      });
      expect(batTarget.command).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(batTarget.shell).toBe(false);
      expect(batTarget.windowsVerbatimArguments).toBe(true);
      expect(batTarget.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(batTarget.args[3]).toContain("gcloud.bat");

      // Shim embedded `gh.cmd` from another profile falls back to extensionless stem and resolves `gh.exe` with shell: false.
      const stemFallbackExe = resolvePassthroughSpawnSpec({
        binary: "gh.cmd",
        args: ["pr", "list"],
        env,
        platform: "win32",
        isFile,
      });
      expect(stemFallbackExe).toEqual({
        command: "C:\\Tools\\gh.exe",
        args: ["pr", "list"],
        shell: false,
      });
    });

    it("strips agent-cli-shims entries and blocks recursive vault-shim passthrough", async () => {
      const capturedEnvs: Array<NodeJS.ProcessEnv> = [];
      const firstCode = await runAgentCli(
        ["vault-shim", "--binary", "gh", "--shim-dir", "/tmp/custom-shims", "--", "pr", "list"],
        {
          env: {
            PATH: "/tmp/custom-shims:/var/lib/harpia/agent-cli-shims/abc123:/usr/bin",
          },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
          passthrough: async (input) => {
            capturedEnvs.push(input.env);
            return 0;
          },
        },
      );
      expect(firstCode).toBe(0);
      expect(capturedEnvs).toHaveLength(1);
      expect(capturedEnvs[0]?.PATH).toBe("/usr/bin");
      expect(capturedEnvs[0]?.HARPIA_VAULT_SHIM_PASSTHROUGH).toBe("gh");

      let stderrText = "";
      let passthroughCalled = false;
      const recursiveCode = await runAgentCli(
        ["vault-shim", "--binary", "gh.cmd", "--shim-dir", "/tmp/custom-shims", "--", "pr", "list"],
        {
          env: {
            PATH: "/tmp/custom-shims:/usr/bin",
            HARPIA_VAULT_SHIM_PASSTHROUGH: "gh",
          },
          stdout: { write: () => {} },
          stderr: { write: (chunk) => (stderrText += chunk) },
          passthrough: async () => {
            passthroughCalled = true;
            return 0;
          },
        },
      );
      expect(recursiveCode).toBe(127);
      expect(passthroughCalled).toBe(false);
      expect(stderrText).toContain("blocked recursive passthrough");
    });

    it("returns non-zero with a pending SSO notice if harpia_vault_run_cli responds with ssoPending", async () => {
      let stdoutText = "";
      let stderrText = "";

      const exitCode = await runAgentCli(
        [
          "vault-shim",
          "--binary",
          "aws",
          "--shim-dir",
          "/tmp/shims",
          "--",
          "sso",
          "login",
          "--profile",
          "BidChexProduction",
        ],
        {
          env: {
            PATH: "/tmp/shims:/usr/bin",
            HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:3773/mcp",
            HARPIA_AGENT_TOKEN: "tok",
          },
          stdout: { write: (chunk) => (stdoutText += chunk) },
          stderr: { write: (chunk) => (stderrText += chunk) },
          withSession: (_auth, use) =>
            use({
              call: (tool) => {
                if (tool === "harpia_vault_status") {
                  return Effect.succeed({
                    structuredContent: {
                      cliProfiles: [
                        { name: "bidchexproductionaws", binary: "aws", provider: "aws" },
                      ],
                    },
                  });
                }
                return Effect.succeed({
                  structuredContent: {
                    exitCode: 0,
                    stdout: "Browser will not be automatically opened.\n",
                    stderr: "",
                    timedOut: false,
                    ssoPending: {
                      challengeId: "sso_abc123",
                      verificationUrl: "https://oidc.us-east-1.amazonaws.com/authorize?foo=1",
                      userCode: null,
                      expiresAt: "2026-12-21T12:20:00.000Z",
                    },
                  },
                });
              },
            }),
        },
      );

      expect(exitCode).toBe(75);
      expect(stdoutText).toContain("Browser will not be automatically opened.");
      expect(stderrText).toContain("SSO sign-in is pending approval in Harpia");
      expect(stderrText).toContain("sso_abc123");
    });
  });
});
