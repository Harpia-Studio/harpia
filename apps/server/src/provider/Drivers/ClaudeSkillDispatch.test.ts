import { describe, expect, it } from "vite-plus/test";

import {
  hasClaudeSkillMention,
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "./ClaudeSkillDispatch.ts";

const skillPath = (name: string) => `/home/me/.claude/skills/${name}/SKILL.md`;

const skillMap = (names: Iterable<string>) =>
  new Map<string, ClaudeSkillTarget>([...names].map((name) => [name, { path: skillPath(name) }]));

const SKILLS = skillMap(["2spec", "implement", "review", "re-release-version"]);

describe("planClaudeSkillDispatch", () => {
  // regression: #9128 skills picked from the composer did not run
  it("leaves a prompt without a known skill untouched", () => {
    expect(planClaudeSkillDispatch("fix the build", SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch("echo $HOME then $unknown", SKILLS)).toBeUndefined();
  });

  it("keeps the whole request ahead of a mid-prompt slash command", () => {
    expect(planClaudeSkillDispatch("ok, now $implement all the tickets", SKILLS)).toEqual({
      leadingText: "ok, now /implement all the tickets",
      commandText: "/implement all the tickets",
    });
  });

  it("keeps a mention that opens the prompt as a single command block", () => {
    expect(planClaudeSkillDispatch("$review\nfocus on auth", SKILLS)).toEqual({
      leadingText: undefined,
      commandText: "/review\nfocus on auth",
    });
  });

  it("dispatches the last mention and rewrites earlier ones inline", () => {
    expect(planClaudeSkillDispatch("$review the diff, then $implement the fixes", SKILLS)).toEqual({
      leadingText: "/review the diff, then /implement the fixes",
      commandText: "/implement the fixes",
    });
  });

  it("separates punctuation typed after the last mention from the command name", () => {
    expect(planClaudeSkillDispatch("ok, run $review, then stop.", SKILLS)).toEqual({
      leadingText: "ok, run /review, then stop.",
      commandText: "/review , then stop.",
    });
    expect(planClaudeSkillDispatch("请用 $review，$implement。", SKILLS)?.commandText).toBe(
      "/implement 。",
    );
  });

  it("bounds notes for repeated user-only skills and leaves the native dispatch unannotated", () => {
    const skills = new Map([
      ["interrogate", { path: skillPath("interrogate"), userInvocationOnly: true }],
      ["implement", { path: skillPath("implement"), userInvocationOnly: true }],
    ]);
    expect(
      planClaudeSkillDispatch(
        "$interrogate then $interrogate then $implement and $implement the fixes",
        skills,
      ),
    ).toEqual({
      leadingText: `/interrogate [The user invoked this skill. Follow the instructions at: ${skillPath("interrogate")}] then /interrogate then /implement and /implement the fixes`,
      commandText: "/implement the fixes",
    });
  });

  it("dispatches standalone /name for slash-only skills and ignores file paths or blocked skills", () => {
    const skills = new Map<string, ClaudeSkillTarget>([
      ["interrogate", { path: skillPath("interrogate"), userInvocationOnly: true }],
      ["implement", { path: skillPath("implement"), userInvocationOnly: true }],
    ]);
    expect(hasClaudeSkillMention("/interrogate focus on auth")).toBe(true);
    expect(hasClaudeSkillMention("/interrogate/notes.md")).toBe(false);
    expect(hasClaudeSkillMention("history /interrogate\n\nplain prompt", 22)).toBe(false);
    expect(hasClaudeSkillMention("history\n\n/interrogate now", 9)).toBe(true);

    expect(planClaudeSkillDispatch("/interrogate focus on auth", skills)).toEqual({
      leadingText: undefined,
      commandText: "/interrogate focus on auth",
    });
    expect(planClaudeSkillDispatch("/interrogate then $implement the fixes", skills)).toEqual({
      leadingText: `/interrogate [The user invoked this skill. Follow the instructions at: ${skillPath("interrogate")}] then /implement the fixes`,
      commandText: "/implement the fixes",
    });
    expect(planClaudeSkillDispatch("/interrogate/notes.md", skills)).toBeUndefined();
    expect(planClaudeSkillDispatch("/disabled-skill run", skills)).toBeUndefined();
  });

  it("annotates non-native slash-only plugin skills on standalone /name and mid-prompt $name", () => {
    const pluginPath = "/home/me/.harpia/plugins/acme/skills/deploy/SKILL.md";
    const skills = new Map<string, ClaudeSkillTarget>([
      ["acme:deploy", { path: pluginPath, userInvocationOnly: true, nativeDispatch: false }],
    ]);
    expect(planClaudeSkillDispatch("/acme:deploy --dry-run", skills)).toEqual({
      leadingText: undefined,
      commandText: `/acme:deploy [The user invoked this skill. Follow the instructions at: ${pluginPath}] --dry-run`,
    });
    expect(planClaudeSkillDispatch("please run $acme:deploy now", skills)).toEqual({
      leadingText: undefined,
      commandText: `please run /acme:deploy [The user invoked this skill. Follow the instructions at: ${pluginPath}] now`,
    });
  });
});
