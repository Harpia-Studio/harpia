// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture setup on temp dirs
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture path helpers
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  canonicalGitUrlKey,
  isGitLikeSource,
  isSafePathSegment,
  parseGitSourceUrl,
  parseSkillFrontmatter,
  readSkillFromDir,
  resolveSafeSubdir,
  sanitizeSlug,
  scanSourceRepo,
} from "./pluginsParser.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("pluginsParser", () => {
  it("parses GitHub shorthands and rejects credentials or query strings", () => {
    expect(isGitLikeSource("jpster/pster-plugins")).toBe(true);
    expect(isGitLikeSource("github:jpster/pster-plugins")).toBe(true);
    expect(isGitLikeSource("/home/user/repos/pster-plugins")).toBe(false);

    expect(parseGitSourceUrl("jpster/pster-plugins")).toEqual({
      cloneUrl: "https://github.com/jpster/pster-plugins.git",
      displayName: "jpster/pster-plugins",
      slug: "pster-plugins",
    });
    expect(parseGitSourceUrl("github:jpster/pster-plugins")).toEqual({
      cloneUrl: "https://github.com/jpster/pster-plugins.git",
      displayName: "jpster/pster-plugins",
      slug: "pster-plugins",
    });
    expect(parseGitSourceUrl("ssh://git@github.com/jpster/pster-plugins.git")).toEqual({
      cloneUrl: "ssh://git@github.com/jpster/pster-plugins.git",
      displayName: "jpster/pster-plugins",
      slug: "pster-plugins",
    });
    expect("error" in parseGitSourceUrl("https://user:pass@github.com/a/b.git")).toBe(true);
    expect("error" in parseGitSourceUrl("https://token@github.com/a/b.git")).toBe(true);
    expect("error" in parseGitSourceUrl("ssh://-oProxyCommand=id@github.com/a/b.git")).toBe(true);
    expect("error" in parseGitSourceUrl("https://github.com/a/b.git?foo=1")).toBe(true);
  });

  it("blocks path traversal in resolveSafeSubdir", () => {
    const root = "/tmp/fake-repo";
    expect(resolveSafeSubdir(root, "./plugins/blog")).toBe(NodePath.resolve(root, "plugins/blog"));
    expect(resolveSafeSubdir(root, "../outside")).toBeNull();
  });

  it("parses multiline YAML frontmatter and colons in SKILL.md", () => {
    const md = `---
name: blog-writing
description: >
  Writes SEO posts: PT/EN/ES support
  for personal blogs.
---

# Instructions
`;
    expect(parseSkillFrontmatter(md)).toEqual({
      name: "blog-writing",
      description: "Writes SEO posts: PT/EN/ES support for personal blogs.",
    });
  });

  it("scans a marketplace repository (.claude-plugin/marketplace.json)", () => {
    const root = makeTempDir("harpia-marketplace-");
    NodeFS.mkdirSync(NodePath.join(root, ".claude-plugin"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "demo-market",
        plugins: [
          {
            name: "alpha",
            displayName: "Alpha Suite",
            source: "./plugins/alpha",
            description: "Alpha tools",
          },
        ],
      }),
    );
    const skillDir = NodePath.join(root, "plugins", "alpha", "skills", "hello");
    NodeFS.mkdirSync(skillDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(skillDir, "SKILL.md"),
      "---\nname: hello-skill\ndescription: Says hello\n---\n\n# Hello\n",
    );
    const hooksDir = NodePath.join(root, "plugins", "alpha", "hooks");
    NodeFS.mkdirSync(hooksDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(hooksDir, "hooks.json"),
      JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: "command" }] }] } }),
    );

    const scanned = scanSourceRepo(root);
    expect(scanned.repoType).toBe("marketplace");
    expect(scanned.displayName).toBe("demo-market");
    expect(scanned.plugins).toHaveLength(1);
    expect(scanned.plugins[0]?.name).toBe("alpha");
    expect(scanned.plugins[0]?.displayName).toBe("Alpha Suite");
    expect(scanned.plugins[0]?.hookCount).toBe(1);
    expect(scanned.plugins[0]?.skills.map((s) => s.name)).toEqual(["hello-skill"]);
  });

  it("scans a skills-only repository", () => {
    const root = makeTempDir("harpia-skills-only-");
    const skillDir = NodePath.join(root, "skills", "my-skill");
    NodeFS.mkdirSync(skillDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(skillDir, "SKILL.md"),
      "---\nname: my-skill\ndescription: Custom skill\n---\n\n# Body\n",
    );

    const scanned = scanSourceRepo(root);
    expect(scanned.repoType).toBe("skills-only");
    expect(scanned.plugins).toHaveLength(1);
    expect(scanned.plugins[0]?.skills.map((s) => s.name)).toEqual(["my-skill"]);
  });

  it("hardens sanitizeSlug and isSafePathSegment against dot and traversal segments", () => {
    expect(sanitizeSlug("..")).toBe("plugin");
    expect(sanitizeSlug(".")).toBe("plugin");
    expect(sanitizeSlug("...--...")).toBe("plugin");
    expect(sanitizeSlug("..my-skill..")).toBe("my-skill");

    expect(isSafePathSegment("my-skill")).toBe(true);
    expect(isSafePathSegment("")).toBe(false);
    expect(isSafePathSegment(".")).toBe(false);
    expect(isSafePathSegment("..")).toBe(false);
    expect(isSafePathSegment("../evil")).toBe(false);
    expect(isSafePathSegment("a/b")).toBe(false);
    expect(isSafePathSegment("a\\b")).toBe(false);
    expect(isSafePathSegment("bad\0name")).toBe(false);
  });

  it("rejects unsafe git URLs and canonicalizes equivalent git URLs", () => {
    expect("error" in parseGitSourceUrl("ssh://-oProxyCommand=evil/owner/repo")).toBe(true);
    expect("error" in parseGitSourceUrl("../repo")).toBe(true);
    expect("error" in parseGitSourceUrl("github:../repo")).toBe(true);
    expect("error" in parseGitSourceUrl("https://github.com/owner/-repo")).toBe(true);
    expect("error" in parseGitSourceUrl("ssh://user:pass@github.com/owner/repo.git")).toBe(true);
    expect("error" in parseGitSourceUrl("git@-evil:owner/repo.git")).toBe(true);

    expect(canonicalGitUrlKey("https://GitHub.com/Owner/Repo.git///")).toBe(
      "https://github.com/owner/repo",
    );
    expect(canonicalGitUrlKey("https://github.com/owner/repo")).toBe(
      "https://github.com/owner/repo",
    );
  });

  it("blocks symlink escapes in resolveSafeSubdir", () => {
    const repoRoot = makeTempDir("harpia-symlink-repo-");
    const outsideDir = makeTempDir("harpia-symlink-outside-");
    const linkPath = NodePath.join(repoRoot, "escape");
    NodeFS.symlinkSync(outsideDir, linkPath, "dir");

    expect(resolveSafeSubdir(repoRoot, "./escape")).toBeNull();
  });

  it("parses disable-model-invocation and computes descriptionCharCount", () => {
    const slashOnlyMd = `---
name: deploy-prod
description: "  Deploys production builds safely.  "
disable-model-invocation: true
---

# Deploy
`;
    expect(parseSkillFrontmatter(slashOnlyMd)).toEqual({
      name: "deploy-prod",
      description: "Deploys production builds safely.",
      frontmatterUserInvocationOnly: true,
    });

    const autoMd = `---
name: lint-check
description: Runs linter
disable-model-invocation: false
---
`;
    expect(parseSkillFrontmatter(autoMd)).toEqual({
      name: "lint-check",
      description: "Runs linter",
    });

    const root = makeTempDir("harpia-skill-brief-");
    const slashDir = NodePath.join(root, "deploy-prod");
    NodeFS.mkdirSync(slashDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(slashDir, "SKILL.md"), slashOnlyMd);

    const brief = readSkillFromDir(slashDir);
    expect(brief).toMatchObject({
      name: "deploy-prod",
      description: "Deploys production builds safely.",
      descriptionCharCount: "Deploys production builds safely.".length,
      frontmatterUserInvocationOnly: true,
    });

    const noDescDir = NodePath.join(root, "bare-skill");
    NodeFS.mkdirSync(noDescDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(noDescDir, "SKILL.md"), "---\nname: bare-skill\n---\n");
    const bareBrief = readSkillFromDir(noDescDir);
    expect(bareBrief).toMatchObject({
      name: "bare-skill",
      descriptionCharCount: 0,
    });
    expect(bareBrief?.frontmatterUserInvocationOnly).toBeUndefined();
  });
});
