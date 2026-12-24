// oxlint-disable-next-line effecttsgo/node-builtin-import -- creates temporary symlinked plugin fixture directories for unit tests
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- constructs fixture paths
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { applySkillsPluginAttribution } from "./skillPluginAttribution.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "harpia-skill-attr-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("applySkillsPluginAttribution", () => {
  it("resolves sourceName and pluginName through symlinks to marketplace plugin repos", () => {
    const root = makeTempDir();
    const marketplaceRoot = NodePath.join(root, "bidchex-plugins");
    const pluginRoot = NodePath.join(marketplaceRoot, "plugins", "bidchex-deploy");
    const skillDir = NodePath.join(pluginRoot, "skills", "deploy-release");
    const agentsSkillsDir = NodePath.join(root, ".agents", "skills");

    NodeFS.mkdirSync(NodePath.join(marketplaceRoot, ".claude-plugin"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(marketplaceRoot, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name: "bidchex-plugins" }),
    );
    NodeFS.mkdirSync(NodePath.join(pluginRoot, ".claude-plugin"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(pluginRoot, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "bidchex-deploy" }),
    );
    NodeFS.mkdirSync(skillDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(skillDir, "SKILL.md"), "---\nname: deploy-release\n---\n");

    NodeFS.mkdirSync(agentsSkillsDir, { recursive: true });
    const symlinkPath = NodePath.join(agentsSkillsDir, "deploy-release");
    NodeFS.symlinkSync(skillDir, symlinkPath);

    const [attributed] = applySkillsPluginAttribution([
      {
        name: "deploy-release",
        path: NodePath.join(symlinkPath, "SKILL.md"),
        scope: "user",
        enabled: true,
      },
    ]);

    expect(attributed?.pluginName).toBe("bidchex-deploy");
    expect(attributed?.sourceName).toBe("bidchex-plugins");
  });

  it("leaves standalone non-plugin skills without plugin attribution", () => {
    const root = makeTempDir();
    const skillDir = NodePath.join(root, ".agents", "skills", "standalone-skill");
    NodeFS.mkdirSync(skillDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(skillDir, "SKILL.md"), "---\nname: standalone-skill\n---\n");

    const original = {
      name: "standalone-skill",
      path: NodePath.join(skillDir, "SKILL.md"),
      scope: "user",
      enabled: true,
    };
    const [attributed] = applySkillsPluginAttribution([original]);

    expect(attributed).toBe(original);
    expect(attributed?.pluginName).toBeUndefined();
    expect(attributed?.sourceName).toBeUndefined();
  });

  it("falls back to displayName prefix when path has no plugin manifest", () => {
    const [attributed] = applySkillsPluginAttribution([
      {
        name: "review",
        displayName: "my-plugin:review",
        path: "/nonexistent/review/SKILL.md",
        scope: "user",
        enabled: true,
      },
    ]);

    expect(attributed?.pluginName).toBe("my-plugin");
    expect(attributed?.sourceName).toBeUndefined();
  });

  it("does not treat dot-directories like .claude as a sourceName", () => {
    const root = makeTempDir();
    const skillDir = NodePath.join(root, ".claude", "plugins", "my-plugin", "skills", "lint-check");
    NodeFS.mkdirSync(skillDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(skillDir, "SKILL.md"), "---\nname: lint-check\n---\n");

    const [attributed] = applySkillsPluginAttribution([
      {
        name: "lint-check",
        path: NodePath.join(skillDir, "SKILL.md"),
        scope: "user",
        enabled: true,
      },
    ]);

    expect(attributed?.pluginName).toBe("my-plugin");
    expect(attributed?.sourceName).toBeUndefined();
  });
});
