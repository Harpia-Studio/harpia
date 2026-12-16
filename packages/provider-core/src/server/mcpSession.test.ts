// oxlint-disable effecttsgo/node-builtin-import -- unit test inspects temp shim files created synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  AGENT_CLI_ENDPOINT_ENV,
  AGENT_CLI_TOKEN_ENV,
  AGENT_SESSION_ENV,
  ensureAgentCliShimDir,
  stripInheritedAgentCliEnv,
  withAgentCliEnvironment,
  withAgentDeviceEnvironment,
} from "./mcpSession.ts";

describe("device CLI environment", () => {
  it("preserves provider credentials and commands while routing devices to the owned daemon", () => {
    const environment = withAgentDeviceEnvironment(
      { PATH: "/provider/bin:/usr/bin", PROVIDER_KEY: "fixture" },
      {
        agentDeviceEnvironment: {
          PATH: "/t3/device/bin",
          PATH_SEPARATOR: ":",
          AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
        },
      },
    );
    expect(environment).toEqual({
      PATH: "/t3/device/bin:/provider/bin:/usr/bin",
      PROVIDER_KEY: "fixture",
      AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
    });
  });
});

describe("agent CLI environment and shim", () => {
  it("strips inherited HARPIA_AGENT_*, HARPIA_AGENT_SESSION, T3_ACP_MCP_*, and HARPIA_THREAD_ID keys case-insensitively", () => {
    const stripped = stripInheritedAgentCliEnv({
      PATH: "/usr/bin",
      KEEP_ME: "1",
      HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:1111/mcp",
      harpia_agent_token: "Bearer parent-cli",
      [AGENT_SESSION_ENV]: "1",
      harpia_agent_session: "1",
      T3_ACP_MCP_AUTHORIZATION: "Bearer parent-acp",
      t3_acp_mcp_endpoint: "http://127.0.0.1:1111/mcp",
      HARPIA_THREAD_ID: "parent-thread",
    });
    expect(stripped).toEqual({
      PATH: "/usr/bin",
      KEEP_ME: "1",
    });
  });

  it("strips inherited tokens before injecting CLI-scoped credentials and PATH shim", () => {
    const environment = withAgentCliEnvironment(
      {
        PATH: "/usr/bin",
        HARPIA_AGENT_TOKEN: "Bearer stale-parent",
        [AGENT_SESSION_ENV]: "1",
        T3_ACP_MCP_AUTHORIZATION: "Bearer stale-acp",
        HARPIA_THREAD_ID: "stale-thread",
      },
      {
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer full-native-token",
        agentCliAuthorizationHeader: "Bearer cli-scoped-token",
        agentCliShimDir: "/tmp/harpia-shim",
      },
      { platform: "linux" },
    );

    expect(environment).toEqual({
      PATH: "/tmp/harpia-shim:/usr/bin",
      [AGENT_CLI_ENDPOINT_ENV]: "http://127.0.0.1:3773/mcp",
      [AGENT_CLI_TOKEN_ENV]: "Bearer cli-scoped-token",
    });
  });

  it("strips inherited tokens even when no MCP session is active", () => {
    const environment = withAgentCliEnvironment(
      {
        PATH: "/usr/bin",
        HARPIA_AGENT_TOKEN: "Bearer stale-parent",
        [AGENT_SESSION_ENV]: "1",
        T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1111/mcp",
        HARPIA_THREAD_ID: "stale-thread",
      },
      undefined,
    );

    expect(environment).toEqual({ PATH: "/usr/bin" });
  });

  it("writes executable POSIX and Windows .cmd shims idempotently for node+entrypoint and standalone binaries", () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "harpia-shim-test-"));
    try {
      const posixDir = ensureAgentCliShimDir({
        nodePath: "/opt/node/bin/node",
        entrypoint: "/opt/harpia/dist/bin.mjs",
        platform: "linux",
        baseDir,
      });
      const posixScriptPath = NodePath.join(posixDir, "harpia-agent");
      const posixContent = NodeFS.readFileSync(posixScriptPath, "utf8");
      expect(posixContent).toBe(
        "#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/opt/node/bin/node' '/opt/harpia/dist/bin.mjs' agent \"$@\"\n",
      );
      expect(NodeFS.statSync(posixScriptPath).mode & 0o111).toBe(0o111);
      expect(
        ensureAgentCliShimDir({
          nodePath: "/opt/node/bin/node",
          entrypoint: "/opt/harpia/dist/bin.mjs",
          platform: "linux",
          baseDir,
        }),
      ).toBe(posixDir);

      const standaloneDir = ensureAgentCliShimDir({
        nodePath: "/opt/harpia/harpia",
        entrypoint: undefined,
        platform: "darwin",
        baseDir,
      });
      expect(NodeFS.readFileSync(NodePath.join(standaloneDir, "harpia-agent"), "utf8")).toBe(
        "#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/opt/harpia/harpia' agent \"$@\"\n",
      );

      const winDir = ensureAgentCliShimDir({
        nodePath: "C:\\Program Files\\Harpia\\node.exe",
        entrypoint: "C:\\Program Files\\Harpia\\bin.mjs",
        platform: "win32",
        baseDir,
      });
      expect(NodeFS.readFileSync(NodePath.join(winDir, "harpia-agent.cmd"), "utf8")).toBe(
        '@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\Program Files\\Harpia\\node.exe" "C:\\Program Files\\Harpia\\bin.mjs" agent %*\r\n',
      );

      const winStandaloneDir = ensureAgentCliShimDir({
        nodePath: "C:\\Program Files\\Harpia\\harpia.exe",
        entrypoint: undefined,
        platform: "win32",
        baseDir,
      });
      expect(NodeFS.readFileSync(NodePath.join(winStandaloneDir, "harpia-agent.cmd"), "utf8")).toBe(
        '@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\Program Files\\Harpia\\harpia.exe" agent %*\r\n',
      );
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
