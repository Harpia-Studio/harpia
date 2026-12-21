import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  SLASH_ONLY_SKILL_MAX_BYTES,
  expandSlashOnlySkillsInText,
  extractInvokedSkillNames,
  readSlashOnlySkillBody,
  stripDisabledSkillMentions,
} from "./slashOnlySkills.ts";

describe("slashOnlySkills", () => {
  it("extracts explicit $name, /name, and /skill:name mentions case-insensitively without duplicates", () => {
    expect(
      extractInvokedSkillNames("Run $Review then /review and /skill:Deploy-App on /usr/bin/node"),
    ).toEqual(["Review", "Deploy-App"]);
  });

  it("ignores currency amounts and file paths", () => {
    expect(extractInvokedSkillNames("Spend $20k on /usr/local/bin/app")).toEqual([]);
  });

  it("strips disabled skill sigils while leaving enabled mentions untouched", () => {
    expect(
      stripDisabledSkillMentions("Use $Blocked, /blocked, /skill:BLOCKED and $Allowed", [
        "blocked",
      ]),
    ).toBe("Use Blocked, blocked, BLOCKED and $Allowed");
  });

  it.effect("injects slashOnlySkills bodies on $name and /name and strips frontmatter", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const skillPath = path.join(dir, "SKILL.md");
      yield* fs.writeFileString(
        skillPath,
        "---\nname: deploy\ndisable-model-invocation: true\n---\n\nRun the deploy checklist.\n",
      );

      const expandedDollar = yield* expandSlashOnlySkillsInText("Please run $Deploy now", {
        disabledSkills: [],
        slashOnlySkills: [{ name: "deploy", path: skillPath }],
      });
      expect(expandedDollar).toContain("Please run $Deploy now");
      expect(expandedDollar).toContain(`<skill name="deploy" location="${skillPath}">`);
      expect(expandedDollar).toContain("Run the deploy checklist.");
      expect(expandedDollar).not.toContain("disable-model-invocation");

      const expandedSlash = yield* expandSlashOnlySkillsInText("/deploy production", {
        disabledSkills: [],
        slashOnlySkills: [{ name: "deploy", path: skillPath }],
      });
      expect(expandedSlash).toContain("Run the deploy checklist.");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("blocks disabledSkills even when also listed in slashOnlySkills", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const skillPath = path.join(dir, "SKILL.md");
      yield* fs.writeFileString(skillPath, "Secret disabled body");

      const expanded = yield* expandSlashOnlySkillsInText("Run $Blocked and /Blocked", {
        disabledSkills: ["blocked"],
        slashOnlySkills: [{ name: "blocked", path: skillPath }],
      });
      expect(expanded).toBe("Run Blocked and Blocked");
      expect(expanded).not.toContain("Secret disabled body");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never fails when a slashOnlySkill file is missing or unreadable", () =>
    Effect.gen(function* () {
      const expanded = yield* expandSlashOnlySkillsInText("Run $ghost", {
        disabledSkills: [],
        slashOnlySkills: [{ name: "ghost", path: "/nonexistent/path/to/SKILL.md" }],
      });
      expect(expanded).toBe("Run $ghost");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("bounds skill body reads to 64KB", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const skillPath = path.join(dir, "SKILL.md");
      yield* fs.writeFileString(skillPath, "x".repeat(SLASH_ONLY_SKILL_MAX_BYTES + 2048));

      const body = yield* readSlashOnlySkillBody(skillPath);
      expect(body).toBeDefined();
      expect(body!.length).toBe(SLASH_ONLY_SKILL_MAX_BYTES);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("is idempotent when a skill tag is already injected in the prompt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const skillPath = path.join(dir, "SKILL.md");
      yield* fs.writeFileString(skillPath, "Deploy instructions");

      const once = yield* expandSlashOnlySkillsInText("Run $deploy", {
        disabledSkills: [],
        slashOnlySkills: [{ name: "deploy", path: skillPath }],
      });
      const twice = yield* expandSlashOnlySkillsInText(once, {
        disabledSkills: [],
        slashOnlySkills: [{ name: "deploy", path: skillPath }],
      });
      expect(twice).toBe(once);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves body horizontal rules, respects mentionsFrom and <harpia_context>, and escapes closing tags",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const skillPath = path.join(dir, "SKILL.md");
        yield* fs.writeFileString(
          skillPath,
          "\uFEFF---\nname: deploy\n--- \nStep one with </skill> note.\n\n---\n\nStep two.\n",
        );

        const handoff = "Prior turn used $deploy.\n\nCurrent turn asks a question.";
        expect(
          yield* expandSlashOnlySkillsInText(
            handoff,
            { disabledSkills: [], slashOnlySkills: [{ name: "deploy", path: skillPath }] },
            { mentionsFrom: "Prior turn used $deploy.\n\n".length },
          ),
        ).toBe(handoff);

        const withContext =
          'Inspect [Terminal: out; ref=t1]\n\n<harpia_context version="1">\n<context kind="terminal" id="t1">\n  $deploy\n</context>\n</harpia_context>';
        expect(
          yield* expandSlashOnlySkillsInText(withContext, {
            disabledSkills: [],
            slashOnlySkills: [{ name: "deploy", path: skillPath }],
          }),
        ).toBe(withContext);

        const withSkillTagInContext =
          'Run $deploy\n\n<harpia_context version="1">\n<context kind="terminal" id="t1">\n  <skill name="deploy">\n</context>\n</harpia_context>';
        const expandedWithContextTag = yield* expandSlashOnlySkillsInText(
          withSkillTagInContext,
          {
            disabledSkills: [],
            slashOnlySkills: [{ name: "deploy", path: skillPath }],
          },
          { mentionsFrom: -5 },
        );
        expect(expandedWithContextTag).toContain(`<skill name="deploy" location="${skillPath}">`);

        const rewrittenWithInvokedSuffix = `${withSkillTagInContext}\n\n<invoked_skills>\n<skill name="other">\nOther body\n</skill>\n</invoked_skills>`;
        const expandedRewritten = yield* expandSlashOnlySkillsInText(
          rewrittenWithInvokedSuffix,
          {
            disabledSkills: [],
            slashOnlySkills: [{ name: "deploy", path: skillPath }],
          },
          { mentionSourceText: withSkillTagInContext },
        );
        expect(expandedRewritten).toContain(`<skill name="deploy" location="${skillPath}">`);

        const expanded = yield* expandSlashOnlySkillsInText("Run $deploy now", {
          disabledSkills: [],
          slashOnlySkills: [{ name: "deploy", path: skillPath }],
        });
        expect(expanded).toContain("Step one with &lt;/skill> note.\n\n---\n\nStep two.");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
