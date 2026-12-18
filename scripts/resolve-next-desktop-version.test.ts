import { describe, expect, it } from "vite-plus/test";

import {
  hasFeatCommit,
  resolveNextDesktopVersion,
  shouldSkipRelease,
} from "./resolve-next-desktop-version.ts";

describe("resolve-next-desktop-version", () => {
  it("uses baseVersion when no tag exists for the current major", () => {
    expect(
      resolveNextDesktopVersion({
        baseVersion: "0.1.16",
        existingTags: [],
        commitSubjectsSinceLatestTag: ["feat(web): something"],
      }),
    ).toEqual({ version: "0.1.16", latestTagForMajor: null });
  });

  it("bumps patch for non-feat commits within the same major", () => {
    expect(
      resolveNextDesktopVersion({
        baseVersion: "0.1.16",
        existingTags: ["v0.1.15", "v0.1.16"],
        commitSubjectsSinceLatestTag: ["fix(desktop): handle tray click", "chore: tidy workflow"],
      }),
    ).toEqual({ version: "0.1.17", latestTagForMajor: "v0.1.16" });
  });

  it("bumps minor for feat commits (including emoji prefixes and breaking markers) without bumping major", () => {
    expect(
      resolveNextDesktopVersion({
        baseVersion: "0.1.16",
        existingTags: ["v0.1.16"],
        commitSubjectsSinceLatestTag: ["✨ feat(desktop)!: breaking change stays in major 0"],
      }),
    ).toEqual({ version: "0.2.0", latestTagForMajor: "v0.1.16" });

    expect(hasFeatCommit(["feat: add thing"])).toBe(true);
    expect(hasFeatCommit(["✨ feat(web): add thing"])).toBe(true);
    expect(hasFeatCommit(["fix(web): feat-like word in description"])).toBe(false);
  });

  it("honors a manual major bump in package.json", () => {
    expect(
      resolveNextDesktopVersion({
        baseVersion: "1.0.0",
        existingTags: ["v0.1.16", "v0.9.3"],
        commitSubjectsSinceLatestTag: ["feat: launch v1"],
      }),
    ).toEqual({ version: "1.0.0", latestTagForMajor: null });
  });

  it("ignores prerelease tags when computing stable versions", () => {
    expect(
      resolveNextDesktopVersion({
        baseVersion: "0.1.16",
        existingTags: ["v0.1.16", "v0.2.0-nightly.20261218.1"],
        commitSubjectsSinceLatestTag: ["fix: small tweak"],
      }),
    ).toEqual({ version: "0.1.17", latestTagForMajor: "v0.1.16" });
  });

  it("detects [skip release] in commit messages", () => {
    expect(shouldSkipRelease("chore: update workflow [skip release]")).toBe(true);
    expect(shouldSkipRelease("fix: normal commit")).toBe(false);
  });
});
