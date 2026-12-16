import { describe, expect, it } from "vite-plus/test";

import { openCode2DeniedSkillRules, stepContextUsage } from "./adapter.ts";

describe("OpenCode v2 stepContextUsage", () => {
  it("maps observed step tokens into a ThreadTokenUsageSnapshot with positive maxTokens", () => {
    expect(
      stepContextUsage(
        {
          input: 120,
          output: 30,
          reasoning: 10,
          cache: { read: 40, write: 15 },
        },
        200_000,
      ),
    ).toEqual({
      usedTokens: 205,
      maxTokens: 200_000,
      inputTokens: 175,
      cachedInputTokens: 40,
      outputTokens: 30,
      reasoningOutputTokens: 10,
    });
  });

  it("omits maxTokens when the model context window is unknown or non-positive", () => {
    expect(
      stepContextUsage(
        {
          input: 10,
          output: 5,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        undefined,
      ),
    ).toEqual({
      usedTokens: 15,
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 5,
      reasoningOutputTokens: 0,
    });
  });
});

describe("OpenCode v2 openCode2DeniedSkillRules", () => {
  it("emits deduplicated skill:deny rules for both disabledSkills and slashOnlySkills", () => {
    expect(openCode2DeniedSkillRules(["blocked", "Shared"], ["shared", "deploy"])).toEqual([
      { action: "skill", resource: "blocked", effect: "deny" },
      { action: "skill", resource: "Shared", effect: "deny" },
      { action: "skill", resource: "deploy", effect: "deny" },
    ]);
  });
});
