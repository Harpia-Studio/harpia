import { formatProviderSkillDisplayName } from "@harpia/shared/inlineSkills";
import type { ServerProviderSkill } from "@harpia/contracts";
import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  scoreProviderSkillQuery,
} from "@harpia/client-runtime/providerSkills";
import { insertRankedSearchResult, normalizeSearchQuery } from "@harpia/shared/searchRanking";

export function scoreProviderSkill(skill: ServerProviderSkill, rawQuery: string): number | null {
  return scoreProviderSkillQuery(skill, rawQuery);
}

export function searchProviderSkills(
  skills: ReadonlyArray<ServerProviderSkill>,
  query: string,
  limit = Number.POSITIVE_INFINITY,
): ServerProviderSkill[] {
  const enabledSkills = dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable));
  const normalizedQuery = normalizeSearchQuery(query, { trimLeadingPattern: /^\p{Sc}+/u });

  if (!normalizedQuery) {
    return enabledSkills;
  }

  const ranked: Array<{
    item: ServerProviderSkill;
    score: number;
    tieBreaker: string;
  }> = [];

  for (const skill of enabledSkills) {
    const score = scoreProviderSkill(skill, normalizedQuery);
    if (score === null) {
      continue;
    }

    insertRankedSearchResult(
      ranked,
      {
        item: skill,
        score,
        tieBreaker: `${formatProviderSkillDisplayName(skill).toLowerCase()}\u0000${skill.name}`,
      },
      limit,
    );
  }

  return ranked.map((entry) => entry.item);
}
