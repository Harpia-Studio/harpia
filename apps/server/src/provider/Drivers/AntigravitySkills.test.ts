import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { discoverAntigravitySkills, resolveAntigravitySkillPrompt } from "./AntigravitySkills.ts";
import { symlinksSupported } from "@harpia/shared/testing/symlinks";

const writeSkill = Effect.fn("writeSkill")(function* (directory: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  const skillPath = path.join(directory, "SKILL.md");
  yield* fileSystem.writeFileString(skillPath, contents);
  return skillPath;
});

const makeWorkspace = Effect.fn("makeWorkspace")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temporaryDirectory = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "harpia-antigravity-skills-",
  });
  return {
    cwd: path.join(temporaryDirectory, "workspace"),
    userHome: path.join(temporaryDirectory, "home"),
    profileDirectory: path.join(temporaryDirectory, "profile"),
  };
});

it.layer(NodeServices.layer)("discoverAntigravitySkills", (it) => {
  it.effect("reads skill names, descriptions and paths from the current native roots", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const roots = [
        { directory: path.join(input.userHome, ".gemini", "config", "skills"), scope: "user" },
        { directory: path.join(input.cwd, ".gemini", "skills"), scope: "project" },
        {
          directory: path.join(input.userHome, ".gemini", "antigravity-cli", "skills"),
          scope: "user",
        },
        { directory: path.join(input.cwd, ".agents", "skills"), scope: "project" },
      ];
      const expected = [];
      for (const [index, root] of roots.entries()) {
        const name = index === 0 ? "2026" : `review-${index}`;
        const description = index === 1 ? "1.0" : `Review changes in root ${index}.`;
        const skillPath = yield* writeSkill(
          path.join(root.directory, name),
          `---\nname: ${name}\ndescription: ${description}\n---\n# Review\n`,
        );
        expected.push({ name, description, path: skillPath, scope: root.scope, enabled: true });
      }

      assert.deepEqual(yield* discoverAntigravitySkills(input), expected);
    }),
  );

  it.effect("reads skills from enabled plugins in the instance's Antigravity profile", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* makeWorkspace();
      const profileDirectory = path.join(
        workspace.userHome,
        "harpia",
        "providers",
        "antigravity",
        "p",
      );
      const plugins = path.join(profileDirectory, "config", "plugins");
      const skill = (name: string) => `---\nname: ${name}\ndescription: From ${name}.\n---\n`;
      for (const plugin of ["demo", "off", "solo"]) {
        yield* writeSkill(
          path.join(plugins, plugin, "skills", `${plugin}-skill`),
          skill(`${plugin}-skill`),
        );
      }
      // agy adds the manifest's skill paths to skills/: a collection, a skill folder at any
      // depth, or a SKILL.md file. The .antigravity-plugin manifest wins over plugin.json.
      yield* fileSystem.makeDirectory(path.join(plugins, "demo", ".antigravity-plugin"));
      yield* fileSystem.writeFileString(
        path.join(plugins, "demo", ".antigravity-plugin", "plugin.json"),
        JSON.stringify({
          name: "demo",
          skills: ["./engineering", "skills/cat/listed", "./files/by-file/SKILL.md"],
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(plugins, "demo", "plugin.json"),
        JSON.stringify({ name: "demo", skills: ["./shadowed"] }),
      );
      for (const [folder, name] of [
        ["engineering/collected", "demo-collected"],
        ["skills/cat/listed", "demo-listed"],
        ["skills/cat/unlisted", "demo-unlisted"],
        ["files/by-file", "demo-by-file"],
        ["shadowed/ignored", "demo-shadowed"],
      ] as const) {
        yield* writeSkill(path.join(plugins, "demo", folder), skill(name));
      }
      yield* fileSystem.writeFileString(path.join(plugins, "off", "plugin.json"), "{}");
      // agy accepts a single path string and a manifest that starts with a byte order mark.
      yield* fileSystem.writeFileString(
        path.join(plugins, "solo", "plugin.json"),
        `\uFEFF${JSON.stringify({ name: "solo", skills: "./only" })}`,
      );
      yield* writeSkill(path.join(plugins, "solo", "only", "solo-only"), skill("solo-only"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "config.json"),
        JSON.stringify({ plugins: { off: { enabled: false } } }),
      );
      yield* fileSystem.writeFileString(path.join(plugins, ".DS_Store"), "x");
      const input = { ...workspace, profileDirectory };

      assert.deepEqual(
        (yield* discoverAntigravitySkills(input)).map(({ displayName }) => displayName),
        [
          "demo:demo-by-file",
          "demo:demo-collected",
          "demo:demo-listed",
          "demo:demo-skill",
          "solo:solo-only",
          "solo:solo-skill",
        ],
      );
    }),
  );

  it.effect("skips plugins whose manifest disables them unless config.json enables them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* makeWorkspace();
      const profileDirectory = path.join(
        workspace.userHome,
        "harpia",
        "providers",
        "antigravity",
        "p",
      );
      const plugins = path.join(profileDirectory, "config", "plugins");
      for (const [plugin, manifest] of [
        ["ok", { name: "ok" }],
        ["off", { name: "off", disabled: true }],
        ["back", { name: "back", disabled: true }],
      ] as const) {
        yield* writeSkill(
          path.join(plugins, plugin, "skills", `${plugin}-skill`),
          `---\nname: ${plugin}-skill\ndescription: From ${plugin}.\n---\n`,
        );
        yield* fileSystem.writeFileString(
          path.join(plugins, plugin, "plugin.json"),
          JSON.stringify(manifest),
        );
      }
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "config.json"),
        JSON.stringify({ plugins: { back: { enabled: true } } }),
      );

      assert.deepEqual(
        (yield* discoverAntigravitySkills({ ...workspace, profileDirectory })).map(
          ({ displayName }) => displayName,
        ),
        ["back:back-skill", "ok:ok-skill"],
      );
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "follows directory symlinks used to install shared skills",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const sourceDirectory = path.join(input.userHome, "shared-review");
        yield* writeSkill(sourceDirectory, "---\nname: review\n---\n");
        const root = path.join(input.cwd, ".agents", "skills");
        const linkedDirectory = path.join(root, "review");
        yield* fileSystem.makeDirectory(root, { recursive: true });
        yield* fileSystem.symlink(sourceDirectory, linkedDirectory);

        assert.deepEqual(yield* discoverAntigravitySkills(input), [
          {
            name: "review",
            path: path.join(linkedDirectory, "SKILL.md"),
            scope: "project",
            enabled: true,
          },
        ]);
      }),
  );

  it.effect("keeps a skill whose plain description contains ': ', as agy does", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const skillPath = yield* writeSkill(
        path.join(input.cwd, ".agents", "skills", "demo"),
        "---\nname: demo\ndescription: First sentence. Second part: detail after colon.\n---\n\nSkill body.\n",
      );

      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        {
          name: "demo",
          description: "First sentence. Second part: detail after colon.",
          path: skillPath,
          scope: "project",
          enabled: true,
        },
      ]);
    }),
  );

  it.effect("rejects frontmatter that does not close within the per-skill limit", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const root = path.join(input.cwd, ".agents", "skills");
      const largeBodyPath = yield* writeSkill(
        path.join(root, "large-body"),
        `---\nname: large-body\n---\n${"x".repeat(2_000_000)}`,
      );
      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        { name: "large-body", path: largeBodyPath, scope: "project", enabled: true },
      ]);

      const skillPath = yield* writeSkill(
        path.join(root, "oversized"),
        `---\nname: oversized\ndescription: ${"x".repeat(1_000_000)}\n---\n`,
      );
      const result = yield* discoverAntigravitySkills(input).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure.reason, "scan-budget-exhausted");
        assert.equal(result.failure.path, skillPath);
      }
    }),
  );

  it.effect(
    "reads skills declared in global and workspace skills.json with filters and inherits",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();

        const sharedSkills = path.join(input.userHome, ".agents", "skills");
        const keptPath = yield* writeSkill(
          path.join(sharedSkills, "yagni"),
          "---\nname: yagni\ndescription: Keep it simple.\n---\n",
        );
        const experimentalPath = yield* writeSkill(
          path.join(sharedSkills, "experimental-draft"),
          "---\nname: experimental-draft\n---\n",
        );

        const inheritedSkills = path.join(input.userHome, "inherited-skills");
        const inheritedPath = yield* writeSkill(
          path.join(inheritedSkills, "linter"),
          "---\nname: linter\n---\n",
        );
        yield* writeSkill(path.join(inheritedSkills, "skipped"), "---\nname: skipped\n---\n");
        yield* writeSkill(path.join(inheritedSkills, "lint-draft"), "---\nname: lint-draft\n---\n");

        const projectSkills = path.join(input.cwd, "tools", "skills");
        const projectPath = yield* writeSkill(
          path.join(projectSkills, "deploy"),
          "---\nname: deploy\n---\n",
        );
        yield* writeSkill(path.join(projectSkills, "internal"), "---\nname: internal\n---\n");
        const releasePath = yield* writeSkill(
          path.join(projectSkills, "public"),
          "---\nname: release\n---\n",
        );
        yield* writeSkill(path.join(projectSkills, "excluded"), "---\nname: excluded-root\n---\n");
        const explicitRoot = path.join(projectSkills, "explicit");
        yield* writeSkill(path.join(explicitRoot, "child"), "---\nname: not-discovered\n---\n");
        yield* fileSystem.writeFileString(path.join(explicitRoot, "SKILL.MD"), "---\n---\n");

        // agy does not expand ~, so a ~/ entry loads nothing.
        yield* writeSkill(
          path.join(input.userHome, "tilde-skills", "tilde"),
          "---\nname: tilde\n---\n",
        );

        const globalConfigDir = path.join(input.userHome, ".gemini", "config");
        const inheritedConfigPath = path.join(input.userHome, "shared-skills.json");
        yield* fileSystem.makeDirectory(globalConfigDir, { recursive: true });
        yield* fileSystem.makeDirectory(path.join(input.cwd, ".agents"), { recursive: true });
        yield* fileSystem.writeFileString(
          inheritedConfigPath,
          JSON.stringify({
            inherits: [{ path: path.join(globalConfigDir, "skills.json") }],
            entries: [{ path: inheritedSkills }],
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(globalConfigDir, "skills.json"),
          JSON.stringify({
            inherits: [{ path: inheritedConfigPath, include_only: ["linter", "lint-.*"] }],
            entries: [
              { path: sharedSkills, exclude: ["experimental-.*"] },
              { path: "~/tilde-skills" },
            ],
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(input.cwd, ".agents", "skills.json"),
          JSON.stringify({
            entries: null,
            inherits: [{ path: "workspace-skills.json", include_only: null }],
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(input.cwd, "workspace-skills.json"),
          JSON.stringify({
            inherits: null,
            entries: [
              { path: "tools/skills/deploy/SKILL.md", exclude: null },
              { path: "tools/skills/internal/SKILL.md", exclude: ["internal"] },
              { path: "tools/skills/public", include_only: ["public"] },
              { path: "tools/skills/excluded", exclude: ["excluded"] },
              { path: "tools/skills/excluded", include_only: ["public"] },
              { path: "tools/skills/explicit" },
            ],
          }),
        );

        assert.deepEqual(yield* discoverAntigravitySkills(input), [
          { name: "deploy", path: projectPath, scope: "project", enabled: true },
          {
            name: "experimental-draft",
            path: experimentalPath,
            scope: "user",
            enabled: true,
          },
          { name: "linter", path: inheritedPath, scope: "user", enabled: true },
          { name: "release", path: releasePath, scope: "project", enabled: true },
          {
            name: "yagni",
            description: "Keep it simple.",
            path: keptPath,
            scope: "user",
            enabled: true,
          },
        ]);
      }),
  );

  it.effect(
    "discovers _agents/_agent skills, walks ancestors up to .git, and discovers slash workflows",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* makeWorkspace();
        const repoRoot = path.join(base.cwd, "monorepo");
        const nestedCwd = path.join(repoRoot, "packages", "app");
        yield* fileSystem.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
        yield* fileSystem.makeDirectory(nestedCwd, { recursive: true });

        // Above .git should not be discovered.
        yield* writeSkill(
          path.join(base.cwd, ".agents", "skills", "outside"),
          "---\nname: outside\n---\n",
        );

        const rootSkillPath = yield* writeSkill(
          path.join(repoRoot, ".agents", "skills", "repo-skill"),
          "---\nname: repo-skill\ndescription: From repo root.\n---\n",
        );
        const underscoreAgentsPath = yield* writeSkill(
          path.join(nestedCwd, "_agents", "skills", "local-win"),
          "---\nname: local-win\n---\n",
        );
        const underscoreAgentPath = yield* writeSkill(
          path.join(repoRoot, "_agent", "skills", "root-win"),
          "---\nname: root-win\n---\n",
        );

        // Workflows with and without frontmatter, plus user global workflow.
        const rootWorkflowsDir = path.join(repoRoot, ".agents", "workflows");
        const localWorkflowsDir = path.join(nestedCwd, "_agents", "workflows");
        const userWorkflowsDir = path.join(base.userHome, ".gemini", "config", "workflows");
        yield* fileSystem.makeDirectory(rootWorkflowsDir, { recursive: true });
        yield* fileSystem.makeDirectory(localWorkflowsDir, { recursive: true });
        yield* fileSystem.makeDirectory(userWorkflowsDir, { recursive: true });

        const deployWorkflowPath = path.join(rootWorkflowsDir, "deploy.md");
        yield* fileSystem.writeFileString(
          deployWorkflowPath,
          "---\ndescription: Deploy the monorepo.\n---\n# Deploy\n",
        );
        const plainWorkflowPath = path.join(localWorkflowsDir, "quick-check.md");
        yield* fileSystem.writeFileString(plainWorkflowPath, "# Quick check\nRun tests.\n");
        const userWorkflowPath = path.join(userWorkflowsDir, "standup.md");
        yield* fileSystem.writeFileString(
          userWorkflowPath,
          "---\ndescription: Daily standup notes.\n---\n",
        );
        // Workflow with same name as an existing skill yields to the skill.
        yield* fileSystem.writeFileString(
          path.join(rootWorkflowsDir, "repo-skill.md"),
          "---\ndescription: Shadowed workflow.\n---\n",
        );

        assert.deepEqual(yield* discoverAntigravitySkills({ ...base, cwd: nestedCwd }), [
          {
            name: "deploy",
            description: "Deploy the monorepo.",
            path: deployWorkflowPath,
            scope: "project",
            enabled: true,
          },
          { name: "local-win", path: underscoreAgentsPath, scope: "project", enabled: true },
          { name: "quick-check", path: plainWorkflowPath, scope: "project", enabled: true },
          {
            name: "repo-skill",
            description: "From repo root.",
            path: rootSkillPath,
            scope: "project",
            enabled: true,
          },
          { name: "root-win", path: underscoreAgentPath, scope: "project", enabled: true },
          {
            name: "standup",
            description: "Daily standup notes.",
            path: userWorkflowPath,
            scope: "user",
            enabled: true,
          },
        ]);
      }),
  );

  it.effect(
    "stops walking ancestors on PermissionDenied when probing .git and falls back to cwd",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* makeWorkspace();
        const nestedCwd = path.join(base.cwd, "parent", "child");
        yield* fileSystem.makeDirectory(nestedCwd, { recursive: true });
        const localSkillPath = yield* writeSkill(
          path.join(nestedCwd, ".agents", "skills", "local-only"),
          "---\nname: local-only\n---\n",
        );
        yield* writeSkill(
          path.join(base.cwd, ".agents", "skills", "unreached-parent"),
          "---\nname: unreached-parent\n---\n",
        );
        const blockedGitMarker = path.join(base.cwd, "parent", ".git");
        const guardedFs: FileSystem.FileSystem = {
          ...fileSystem,
          stat: (filePath) =>
            filePath === blockedGitMarker
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: filePath,
                  }),
                )
              : fileSystem.stat(filePath),
        };

        assert.deepEqual(
          yield* discoverAntigravitySkills({ ...base, cwd: nestedCwd }).pipe(
            Effect.provideService(FileSystem.FileSystem, guardedFs),
          ),
          [{ name: "local-only", path: localSkillPath, scope: "project", enabled: true }],
        );
      }),
  );

  it.effect("parses disable-model-invocation and user-invocable frontmatter flags", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const root = path.join(input.cwd, ".agents", "skills");
      const slashOnlyPath = yield* writeSkill(
        path.join(root, "deploy"),
        "---\nname: deploy\ndescription: Manual deploy.\ndisable-model-invocation: true\n---\n# Deploy\n",
      );
      const modelOnlyPath = yield* writeSkill(
        path.join(root, "internal"),
        "---\nname: internal\ndescription: Agent helper.\nuser-invocable: false\n---\n# Internal\n",
      );
      const defaultPath = yield* writeSkill(
        path.join(root, "regular"),
        "---\nname: regular\ndisable-model-invocation: false\nuser-invocable: true\n---\n# Regular\n",
      );

      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        {
          name: "deploy",
          description: "Manual deploy.",
          userInvocationOnly: true,
          path: slashOnlyPath,
          scope: "project",
          enabled: true,
        },
        {
          name: "internal",
          description: "Agent helper.",
          userInvocable: false,
          path: modelOnlyPath,
          scope: "project",
          enabled: true,
        },
        {
          name: "regular",
          path: defaultPath,
          scope: "project",
          enabled: true,
        },
      ]);
    }),
  );

  it.effect(
    "resolves invoked $skill mentions into <invoked_skills> with path and body while respecting boundaries",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const root = path.join(input.cwd, ".agents", "skills");
        const emailPath = yield* writeSkill(
          path.join(root, "email-any"),
          "---\nname: email-any\ndescription: Draft human emails.\ndisable-model-invocation: true\n--- \n# Email Any\nFollow write-like-human and close </skill> safely.\n\n---\n\n# Footer\n",
        );
        const agentOnlyPath = yield* writeSkill(
          path.join(root, "agent-only"),
          "---\nname: agent-only\nuser-invocable: false\n---\n# Agent Only\n",
        );
        const skills = yield* discoverAntigravitySkills(input);
        let calls = 0;
        const resolveSkills = () =>
          Effect.sync(() => {
            calls += 1;
            return skills;
          });

        // Plain messages without skill mentions do not scan skills.
        assert.equal(
          yield* resolveAntigravitySkillPrompt("just a normal prompt $20k", resolveSkills),
          "just a normal prompt $20k",
        );
        assert.equal(calls, 0);

        // Inline mention resolves disable-model-invocation skill with path, stripped frontmatter, and dedup.
        const resolved = yield* resolveAntigravitySkillPrompt(
          "me ajuda a $email-any uma resposta par ele e $email-any $HOME $agent-only",
          resolveSkills,
        );
        assert.equal(calls, 1);
        assert.include(resolved, "me ajuda a $email-any uma resposta par ele");
        assert.include(resolved, `<skill name="email-any" path="${emailPath}">`);
        assert.include(
          resolved,
          "# Email Any\nFollow write-like-human and close &lt;/skill> safely.",
        );
        assert.notInclude(resolved, "disable-model-invocation: true");
        assert.notInclude(resolved, agentOnlyPath);
        assert.equal(resolved.split('<skill name="email-any"').length - 1, 1);

        // Mentions inside inline handoff history or trailing <harpia_context> are ignored.
        const handoff = "Earlier turn mentioned $email-any.\n\nCurrent turn without skills.";
        assert.equal(
          yield* resolveAntigravitySkillPrompt(
            handoff,
            resolveSkills,
            "Earlier turn mentioned $email-any.\n\n".length,
          ),
          handoff,
        );
        const withContext =
          'Look at [Terminal: logs; ref=t1]\n\n<harpia_context version="1">\n<context kind="terminal" id="t1">\n  $email-any\n</context>\n</harpia_context>';
        assert.equal(yield* resolveAntigravitySkillPrompt(withContext, resolveSkills), withContext);

        // Missing file still injects the skill path fallback.
        const missingPath = path.join(root, "gone", "SKILL.md");
        const fallback = yield* resolveAntigravitySkillPrompt("$gone please", () =>
          Effect.succeed([{ name: "gone", path: missingPath, scope: "project", enabled: true }]),
        );
        assert.include(fallback, `<skill name="gone" path="${missingPath}">`);
        assert.include(fallback, `Read the skill instructions at: ${missingPath}`);
      }),
  );
});
