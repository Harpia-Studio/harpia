/* oxlint-disable effecttsgo/node-builtin-import -- Unit tests for standalone Collab Server OTA updater. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  CollabOtaManager,
  confirmOtaBootHealthy,
  parseOtaManifest,
  rollbackIfPendingBootFailed,
} from "./ota.ts";

function makeReleaseTarball(
  version: string,
  sha: string,
): {
  readonly bytes: Buffer;
  readonly sha256: string;
} {
  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "collab-ota-stage-"));
  const tarPath = NodePath.join(NodeOS.tmpdir(), `collab-ota-${NodeCrypto.randomUUID()}.tar.gz`);
  try {
    NodeFS.mkdirSync(NodePath.join(stage, "src"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(stage, "src", "bin.ts"),
      `console.log("version=${version}");\n`,
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(stage, "src", "server.ts"),
      `export const version = "${version}";\n`,
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(stage, "ota-build.json"),
      JSON.stringify({ version, sha, shortSha: sha.slice(0, 7), builtAt: "2026-12-18T00:00:00Z" }),
      "utf8",
    );
    NodeChildProcess.execFileSync("tar", ["-czf", tarPath, "-C", stage, "."], { stdio: "pipe" });
    const bytes = NodeFS.readFileSync(tarPath);
    const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    return { bytes, sha256 };
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
    NodeFS.rmSync(tarPath, { force: true });
  }
}

describe("CollabOtaManager", () => {
  it("validates manifest schema and rejects malformed digests or schemes", () => {
    expect(() => parseOtaManifest({ schemaVersion: 2 })).toThrow(/Unsupported/);
    expect(() =>
      parseOtaManifest({
        schemaVersion: 1,
        version: "0.2.0",
        sha: "abcdef1234567890",
        builtAt: "2026-12-18T00:00:00Z",
        tarballUrl: "https://example.com/a.tar.gz",
        sha256: "not-a-sha256",
      }),
    ).toThrow(/sha256/);
    expect(() =>
      parseOtaManifest({
        schemaVersion: 1,
        version: "0.2.0",
        sha: "abcdef1234567890",
        builtAt: "2026-12-18T00:00:00Z",
        tarballUrl: "file:///etc/passwd",
        sha256: "a".repeat(64),
      }),
    ).toThrow(/http/);
  });

  it("rejects SHA-256 mismatch and cleanly applies valid release with atomic symlink swap and rollback", async () => {
    const installDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "collab-ota-install-"));
    try {
      const initialRelease = NodePath.join(installDir, "releases", "0.1.0-aaaaaaa");
      NodeFS.mkdirSync(NodePath.join(initialRelease, "src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(initialRelease, "ota-build.json"),
        JSON.stringify({
          version: "0.1.0",
          sha: "aaaaaaa000000000000000000000000000000000",
          shortSha: "aaaaaaa",
          builtAt: "2026-12-17T00:00:00Z",
        }),
      );
      NodeFS.symlinkSync(initialRelease, NodePath.join(installDir, "current"));

      const bundle = makeReleaseTarball("0.2.0", "bbbbbbb000000000000000000000000000000000");

      // 1. Tampered digest must fail before touching symlink.
      const badFetch = (async (url: string | URL | Request) => {
        const href = String(url);
        if (href.endsWith("manifest.json")) {
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              version: "0.2.0",
              sha: "bbbbbbb000000000000000000000000000000000",
              shortSha: "bbbbbbb",
              builtAt: "2026-12-18T00:00:00Z",
              tarballUrl: "https://example.test/harpia-collab-server.tar.gz",
              sha256: "0".repeat(64),
            }),
            { status: 200 },
          );
        }
        return new Response(new Uint8Array(bundle.bytes), { status: 200 });
      }) as typeof fetch;

      const badOta = new CollabOtaManager({
        enabled: true,
        installDir,
        packageRoot: initialRelease,
        manifestUrl: "https://example.test/manifest.json",
        fetchImpl: badFetch,
      });
      await expect(badOta.applyLatestUpdate()).rejects.toThrow(/SHA-256 mismatch/);
      expect(NodeFS.readlinkSync(NodePath.join(installDir, "current"))).toBe(initialRelease);

      // 2. Valid digest stages release, swaps current -> new release, and requests restart.
      let resolveRestart: (() => void) | null = null;
      const restartRequested = new Promise<void>((resolve) => {
        resolveRestart = resolve;
      });
      const goodFetch = (async (url: string | URL | Request) => {
        const href = String(url);
        if (href.endsWith("manifest.json")) {
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              version: "0.2.0",
              sha: "bbbbbbb000000000000000000000000000000000",
              shortSha: "bbbbbbb",
              builtAt: "2026-12-18T00:00:00Z",
              tarballUrl: "https://example.test/harpia-collab-server.tar.gz",
              sha256: bundle.sha256,
            }),
            { status: 200 },
          );
        }
        return new Response(new Uint8Array(bundle.bytes), { status: 200 });
      }) as typeof fetch;

      const goodOta = new CollabOtaManager({
        enabled: true,
        installDir,
        packageRoot: initialRelease,
        manifestUrl: "https://example.test/manifest.json",
        fetchImpl: goodFetch,
        onRestartRequested: () => {
          resolveRestart?.();
        },
      });

      const status = await goodOta.applyLatestUpdate();
      expect(status.state).toBe("restarting");
      const newTarget = NodeFS.readlinkSync(NodePath.join(installDir, "current"));
      expect(newTarget).toBe(NodePath.join(installDir, "releases", "0.2.0-bbbbbbb"));
      expect(NodeFS.readlinkSync(NodePath.join(installDir, "previous"))).toBe(initialRelease);
      await restartRequested;

      // 3. Simulate boot failure -> preflight rolls back on second boot attempt.
      const firstBoot = rollbackIfPendingBootFailed(installDir);
      expect(firstBoot.rolledBack).toBe(false);
      const secondBoot = rollbackIfPendingBootFailed(installDir);
      expect(secondBoot.rolledBack).toBe(true);
      expect(secondBoot.restoredTarget).toBe(initialRelease);
      expect(NodeFS.readlinkSync(NodePath.join(installDir, "current"))).toBe(initialRelease);

      // 4. Confirming healthy boot clears pending marker.
      NodeFS.writeFileSync(
        NodePath.join(installDir, "pending-verification.json"),
        JSON.stringify({ previousTarget: initialRelease, attempts: 0 }),
      );
      expect(confirmOtaBootHealthy(installDir)).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(installDir, "pending-verification.json"))).toBe(false);
    } finally {
      NodeFS.rmSync(installDir, { recursive: true, force: true });
    }
  });
});
