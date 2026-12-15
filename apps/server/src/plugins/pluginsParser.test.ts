// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture setup on temp dirs
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture path helpers
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  isGitLikeSource,
  parseGitSourceUrl,
  parseSkillFrontmatter,
  resolveSafeSubdir,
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
    expect("error" in parseGitSourceUrl("https://user:pass@github.com/a/b.git")).toBe(true);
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
});
