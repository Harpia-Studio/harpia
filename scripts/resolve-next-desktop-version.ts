// oxlint-disable effecttsgo/node-builtin-import -- Standalone CI version resolver run directly by Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface SemverTriple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const STABLE_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
// Matches Conventional Commits `feat` with optional leading emoji/whitespace (e.g. "✨ feat(web): ...").
const FEAT_COMMIT_RE = /^(?:[^\p{L}\p{N}]+\s*)?feat(?:\([^)]*\))?!?:/u;
const SKIP_RELEASE_RE = /\[skip release\]/i;

export function parseStableSemver(input: string): SemverTriple | null {
  const match = STABLE_VERSION_RE.exec(input.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function formatSemver(version: SemverTriple): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

export function compareSemver(a: SemverTriple, b: SemverTriple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function shouldSkipRelease(headCommitMessage: string): boolean {
  return SKIP_RELEASE_RE.test(headCommitMessage);
}

export function hasFeatCommit(commitSubjects: ReadonlyArray<string>): boolean {
  return commitSubjects.some((subject) => FEAT_COMMIT_RE.test(subject.trim()));
}

/**
 * Computes the next desktop version without ever auto-bumping `major`.
 * `baseVersion` (from `apps/desktop/package.json`) owns the major and minimum floor.
 */
export function resolveNextDesktopVersion(options: {
  readonly baseVersion: string;
  readonly existingTags: ReadonlyArray<string>;
  readonly commitSubjectsSinceLatestTag: ReadonlyArray<string>;
}): { readonly version: string; readonly latestTagForMajor: string | null } {
  const base = parseStableSemver(options.baseVersion);
  if (!base) {
    throw new Error(`Invalid base version: "${options.baseVersion}"`);
  }

  let latest: { readonly tag: string; readonly semver: SemverTriple } | null = null;
  for (const tag of options.existingTags) {
    const parsed = parseStableSemver(tag);
    if (!parsed || parsed.major !== base.major) continue;
    if (!latest || compareSemver(parsed, latest.semver) > 0) {
      latest = { tag, semver: parsed };
    }
  }

  if (!latest || compareSemver(base, latest.semver) > 0) {
    return {
      version: formatSemver(base),
      latestTagForMajor: latest?.tag ?? null,
    };
  }

  const next: SemverTriple = hasFeatCommit(options.commitSubjectsSinceLatestTag)
    ? { major: base.major, minor: latest.semver.minor + 1, patch: 0 }
    : { major: base.major, minor: latest.semver.minor, patch: latest.semver.patch + 1 };

  return {
    version: formatSemver(next),
    latestTagForMajor: latest.tag,
  };
}

function runGit(args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], { encoding: "utf8" }).trim();
}

function main(): void {
  const headMessage = runGit(["log", "-1", "--format=%B"]);
  if (shouldSkipRelease(headMessage)) {
    process.stdout.write(JSON.stringify({ skip: true, version: "" }) + "\n");
    return;
  }

  const pkgPath = NodePath.resolve("apps/desktop/package.json");
  const pkg = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as { version?: string };
  if (!pkg.version) {
    throw new Error(`Missing version in ${pkgPath}`);
  }

  const tagsOutput = runGit(["tag", "--list", "v*.*.*"]);
  const existingTags = tagsOutput ? tagsOutput.split("\n").filter(Boolean) : [];

  const base = parseStableSemver(pkg.version);
  if (!base) {
    throw new Error(`Invalid version in ${pkgPath}: "${pkg.version}"`);
  }

  let latestTag: { readonly tag: string; readonly semver: SemverTriple } | null = null;
  for (const tag of existingTags) {
    const parsed = parseStableSemver(tag);
    if (!parsed || parsed.major !== base.major) continue;
    if (!latestTag || compareSemver(parsed, latestTag.semver) > 0) {
      latestTag = { tag, semver: parsed };
    }
  }

  let commitSubjects: Array<string> = [];
  if (latestTag) {
    const subjectsOutput = runGit(["log", `${latestTag.tag}..HEAD`, "--format=%s"]);
    commitSubjects = subjectsOutput ? subjectsOutput.split("\n").filter(Boolean) : [];
  }

  const { version } = resolveNextDesktopVersion({
    baseVersion: pkg.version,
    existingTags,
    commitSubjectsSinceLatestTag: commitSubjects,
  });

  process.stdout.write(JSON.stringify({ skip: false, version }) + "\n");
}

if (import.meta.main) {
  main();
}
