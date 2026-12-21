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
  stripAgentCliShimDirs,
  stripInheritedAgentCliEnv,
  stripPathDir,
  syncVaultCliShims,
  VAULT_CLI_SHIM_MARKER,
  withAgentCliEnvironment,
  withAgentDeviceEnvironment,
} from "./mcpSession.ts";

describe("device CLI environment", () => {
  it("preserves provider credentials and commands while routing devices to the owned daemon", () => {
    const environment = withAgentDeviceEnvironment(
      { PATH: "/provider/bin:/usr/bin", PROVIDER_KEY: "fixture" },
      {
        agentDeviceEnvironment: {
          PATH: "/harpia/device/bin",
          PATH_SEPARATOR: ":",
          AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
        },
      },
    );
    expect(environment).toEqual({
      PATH: "/harpia/device/bin:/provider/bin:/usr/bin",
      PROVIDER_KEY: "fixture",
      AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
    });
  });
});

describe("agent CLI environment and shim", () => {
  it("strips inherited HARPIA_AGENT_*, HARPIA_AGENT_SESSION, HARPIA_ACP_MCP_*, and HARPIA_THREAD_ID keys case-insensitively", () => {
    const stripped = stripInheritedAgentCliEnv({
      PATH: "/usr/bin",
      KEEP_ME: "1",
      HARPIA_AGENT_ENDPOINT: "http://127.0.0.1:1111/mcp",
      harpia_agent_token: "Bearer parent-cli",
      [AGENT_SESSION_ENV]: "1",
      harpia_agent_session: "1",
      HARPIA_ACP_MCP_AUTHORIZATION: "Bearer parent-acp",
      harpia_acp_mcp_endpoint: "http://127.0.0.1:1111/mcp",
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
        HARPIA_ACP_MCP_AUTHORIZATION: "Bearer stale-acp",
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
        HARPIA_ACP_MCP_ENDPOINT: "http://127.0.0.1:1111/mcp",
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

  it("syncs marked Vault CLI shims, blocks reserved/unsafe names, prunes stale shims, and strips PATH dirs", () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "harpia-vault-shim-test-"));
    try {
      const posixDir = ensureAgentCliShimDir({
        nodePath: "/opt/node/bin/node",
        entrypoint: "/opt/harpia/dist/bin.mjs",
        platform: "linux",
        baseDir,
      });
      const synced = syncVaultCliShims({
        shimDir: posixDir,
        binaries: ["aws", "gh", "git", "sh", "node", "harpia-agent", "../evil", "a/b"],
        platform: "linux",
      });
      expect(synced).toEqual(["aws", "gh"]);
      const awsShim = NodeFS.readFileSync(NodePath.join(posixDir, "aws"), "utf8");
      expect(awsShim).toContain(VAULT_CLI_SHIM_MARKER);
      expect(awsShim).toContain("vault-shim --binary 'aws'");
      expect(NodeFS.statSync(NodePath.join(posixDir, "aws")).mode & 0o111).toBe(0o111);
      expect(NodeFS.existsSync(NodePath.join(posixDir, "git"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(posixDir, "sh"))).toBe(false);

      // Removing "gh" prunes only the stale Vault shim and leaves harpia-agent intact.
      const pruned = syncVaultCliShims({
        shimDir: posixDir,
        binaries: ["aws"],
        platform: "linux",
      });
      expect(pruned).toEqual(["aws"]);
      expect(NodeFS.existsSync(NodePath.join(posixDir, "gh"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(posixDir, "aws"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(posixDir, "harpia-agent"))).toBe(true);

      const winDir = ensureAgentCliShimDir({
        nodePath: "C:\\Harpia\\harpia.exe",
        platform: "win32",
        baseDir,
      });
      const winSynced = syncVaultCliShims({
        shimDir: winDir,
        binaries: [
          "aws.exe",
          "gh.CMD",
          "az.bat",
          "cmd.exe",
          "cmd.bat",
          "harpia-agent.cmd",
          ".exe",
          "powershell",
        ],
        platform: "win32",
      });
      expect(winSynced).toEqual(["aws.exe", "az.bat", "gh.CMD"]);
      expect(NodeFS.existsSync(NodePath.join(winDir, "aws.exe.cmd"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(winDir, "aws.cmd"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(winDir, "gh.cmd"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(winDir, "az.cmd"))).toBe(true);
      const winAws = NodeFS.readFileSync(NodePath.join(winDir, "aws.cmd"), "utf8");
      expect(winAws).toContain("setlocal EnableExtensions DisableDelayedExpansion");
      expect(winAws).toContain(`REM ${VAULT_CLI_SHIM_MARKER}`);
      expect(winAws).toContain('set "_HARPIA_SHIM_DIR=%~dp0"');
      expect(winAws).toContain(
        'if "%_HARPIA_SHIM_DIR:~-1%"=="\\" set "_HARPIA_SHIM_DIR=%_HARPIA_SHIM_DIR:~0,-1%"',
      );
      expect(winAws).toContain(
        'call "%~dp0harpia-agent.cmd" vault-shim --binary "aws.exe" --shim-dir "%_HARPIA_SHIM_DIR%" -- %*',
      );
      expect(winAws).not.toContain('--shim-dir "%~dp0"');

      expect(
        stripPathDir({ PATH: `${posixDir}:/usr/local/bin:/usr/bin` }, posixDir, "linux"),
      ).toEqual({ PATH: "/usr/local/bin:/usr/bin" });
      expect(stripPathDir({ Path: `${winDir};C:\\Windows\\System32` }, winDir, "win32")).toEqual({
        Path: "C:\\Windows\\System32",
      });
      expect(
        stripPathDir({ PATH: `${winDir};C:\\Windows\\System32;D:\\Tools` }, winDir, "win32"),
      ).toEqual({
        PATH: "C:\\Windows\\System32;D:\\Tools",
      });
      // Strips every PATH-cased key on Windows, normalizing `/` vs `\\`.
      expect(
        stripPathDir(
          {
            Path: "C:\\Users\\Me\\shims;C:\\Windows\\System32",
            PATH: "C:/Users/Me/shims/;D:\\Tools",
          },
          "C:\\Users\\Me\\shims",
          "win32",
        ),
      ).toEqual({
        Path: "C:\\Windows\\System32",
        PATH: "D:\\Tools",
      });
      // Strips symlink-aliased shim directories via realpath comparison.
      const realShimDir = NodePath.join(baseDir, "real-shims");
      const linkShimDir = NodePath.join(baseDir, "link-shims");
      NodeFS.mkdirSync(realShimDir, { recursive: true });
      NodeFS.symlinkSync(realShimDir, linkShimDir);
      expect(
        stripPathDir({ PATH: `${linkShimDir}:/usr/local/bin:/usr/bin` }, realShimDir, "linux"),
      ).toEqual({ PATH: "/usr/local/bin:/usr/bin" });
      expect(
        stripPathDir({ PATH: `${realShimDir}:/usr/local/bin:/usr/bin` }, linkShimDir, "linux"),
      ).toEqual({ PATH: "/usr/local/bin:/usr/bin" });

      // stripAgentCliShimDirs removes explicit shimDir, symlinked shimDir, and agent-cli-shims dirs across all PATH keys.
      expect(
        stripAgentCliShimDirs(
          {
            Path: "C:\\Data\\agent-cli-shims\\abc;C:\\Windows\\System32",
            PATH: "C:/Data/harpia-agent-cli-shims/def;C:\\CustomShim;D:\\Tools",
          },
          "C:/CustomShim/",
          "win32",
        ),
      ).toEqual({
        Path: "C:\\Windows\\System32",
        PATH: "D:\\Tools",
      });
      // Ambient `path`/`Path` alongside POSIX `PATH` does not trigger Windows semicolon splitting when platform is omitted.
      expect(
        stripAgentCliShimDirs(
          {
            PATH: "/var/lib/harpia/agent-cli-shims/abc:/usr/local/bin:/usr/bin",
            path: "/ambient/value",
          },
          undefined,
        ),
      ).toEqual({
        PATH: "/usr/local/bin:/usr/bin",
        path: "/ambient/value",
      });
    } finally {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
