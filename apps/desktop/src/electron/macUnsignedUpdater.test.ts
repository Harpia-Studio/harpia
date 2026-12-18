// oxlint-disable effecttsgo/node-builtin-import -- Exercises the POSIX swap script against temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  isAdHocOrUnsignedCodesignOutput,
  isUnsupportedMacUpdateLocation,
  MAC_SWAP_AND_RELAUNCH_SCRIPT,
  resolveMacAppBundlePath,
} from "./macUnsignedUpdater.ts";

describe("macUnsignedUpdater", () => {
  it("resolves enclosing .app bundle path from Electron execPath", () => {
    expect(resolveMacAppBundlePath("/Applications/Harpia.app/Contents/MacOS/Harpia")).toBe(
      "/Applications/Harpia.app",
    );
    expect(
      resolveMacAppBundlePath(
        "/Users/partner/Applications/Harpia (Preview).app/Contents/MacOS/Harpia",
      ),
    ).toBe("/Users/partner/Applications/Harpia (Preview).app");
    expect(resolveMacAppBundlePath("/usr/local/bin/harpia")).toBeNull();
  });

  it("distinguishes ad-hoc/unsigned apps from Developer ID signed apps", () => {
    expect(
      isAdHocOrUnsignedCodesignOutput(
        "Executable=/Applications/Harpia.app/Contents/MacOS/Harpia\nSignature=adhoc\n",
      ),
    ).toBe(true);
    expect(
      isAdHocOrUnsignedCodesignOutput(
        "/Applications/Harpia.app: code object is not signed at all\n",
      ),
    ).toBe(true);
    expect(
      isAdHocOrUnsignedCodesignOutput(
        "Authority=Developer ID Application: Harpia Studio (ABC1234567)\nAuthority=Developer ID Certification Authority\n",
      ),
    ).toBe(false);
  });

  it("rejects DMG mounts and App Translocation paths", () => {
    expect(isUnsupportedMacUpdateLocation("/Volumes/Harpia 0.1.16 Installer/Harpia.app")).toBe(
      true,
    );
    expect(
      isUnsupportedMacUpdateLocation(
        "/private/var/folders/xx/yy/T/AppTranslocation/1234/d/Harpia.app",
      ),
    ).toBe(true);
    expect(isUnsupportedMacUpdateLocation("/Applications/Harpia.app")).toBe(false);
  });

  it("atomically swaps the target .app bundle and cleans up staging artifacts", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "harpia-mac-swap-test-"));
    try {
      const targetApp = NodePath.join(tmpDir, "Harpia App.app");
      const stagingDir = NodePath.join(tmpDir, ".harpia-update-stage");
      const stagedApp = NodePath.join(stagingDir, "Harpia App.app");

      NodeFS.mkdirSync(NodePath.join(targetApp, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(targetApp, "version.txt"), "0.1.16");

      NodeFS.mkdirSync(NodePath.join(stagedApp, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(stagedApp, "version.txt"), "0.1.17");

      // Use a non-existent PID (999999) so the wait loop finishes immediately, and RELAUNCH=0.
      const result = NodeChildProcess.spawnSync(
        "/bin/sh",
        [
          "-c",
          MAC_SWAP_AND_RELAUNCH_SCRIPT,
          "harpia-mac-updater",
          "999999",
          targetApp,
          stagedApp,
          stagingDir,
          "0",
        ],
        { encoding: "utf8" },
      );

      expect(result.status).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(targetApp, "version.txt"), "utf8")).toBe("0.1.17");
      expect(NodeFS.existsSync(stagingDir)).toBe(false);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rolls back to the original .app bundle if the replacement move fails", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "harpia-mac-rollback-test-"));
    try {
      const targetApp = NodePath.join(tmpDir, "Harpia.app");
      const stagingDir = NodePath.join(tmpDir, ".harpia-update-stage");
      const missingStagedApp = NodePath.join(stagingDir, "DoesNotExist.app");

      NodeFS.mkdirSync(NodePath.join(targetApp, "Contents", "MacOS"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(targetApp, "version.txt"), "0.1.16");
      NodeFS.mkdirSync(stagingDir, { recursive: true });

      const result = NodeChildProcess.spawnSync(
        "/bin/sh",
        [
          "-c",
          MAC_SWAP_AND_RELAUNCH_SCRIPT,
          "harpia-mac-updater",
          "999999",
          targetApp,
          missingStagedApp,
          stagingDir,
          "0",
        ],
        { encoding: "utf8" },
      );

      expect(result.status).toBe(1);
      expect(NodeFS.readFileSync(NodePath.join(targetApp, "version.txt"), "utf8")).toBe("0.1.16");
      expect(NodeFS.existsSync(stagingDir)).toBe(false);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
