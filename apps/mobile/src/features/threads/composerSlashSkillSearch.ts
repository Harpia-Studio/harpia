import type { ServerProviderSkill } from "@harpia/contracts";
import {
  providerSkillSearchText,
  scoreProviderSkillQuery,
} from "@harpia/client-runtime/providerSkills";

/** Lower is better; `null` when the skill does not match. */
export function scoreSlashSkillQuery(skill: ServerProviderSkill, query: string): number | null {
  if (!skill.enabled) return null;
  const normalizedQuery = providerSkillSearchText(query);
  const skillQuery =
    normalizedQuery === "skill"
      ? ""
      : normalizedQuery.startsWith("skill:")
        ? normalizedQuery.slice("skill:".length)
        : normalizedQuery;
  if (!skillQuery) return 0;
  return scoreProviderSkillQuery(skill, skillQuery);
}
