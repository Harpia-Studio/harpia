import type { ServerProviderSkill } from "@harpia/contracts";
import { SKILL_MENTION_PATTERN } from "@harpia/shared/composerInlineTokens";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

const STANDALONE_SLASH_SKILL_PATTERN =
  /^(\s*)\/([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)(?=\s|$|[*~.,;:!?…)\]}"'’”»](?:\s|$))/u;

export function hasClaudeSkillMention(text: string, mentionsFrom = 0): boolean {
  const slice = mentionsFrom > 0 ? text.slice(mentionsFrom) : text;
  return (
    STANDALONE_SLASH_SKILL_PATTERN.test(slice) || !slice.matchAll(SKILL_MENTION_PATTERN).next().done
  );
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "path" | "userInvocationOnly"> & {
  /** False when the skill is not discovered by Claude CLI and needs inline path fallback even as the sole mention. */
  readonly nativeDispatch?: boolean;
};

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when the mention opens it. */
  readonly leadingText: string | undefined;
  /** `/name` plus the trailing text, ready to be the message's last text block. */
  readonly commandText: string;
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
): ClaudeSkillDispatch | undefined {
  const mentions: Array<{
    readonly name: string;
    readonly skill: ClaudeSkillTarget;
    readonly start: number;
    readonly end: number;
  }> = [];

  const slashMatch = STANDALONE_SLASH_SKILL_PATTERN.exec(prompt.slice(mentionsFrom));
  if (slashMatch) {
    const name = slashMatch[2] ?? "";
    const skill = skills.get(name);
    if (skill) {
      mentions.push({
        name,
        skill,
        start: mentionsFrom + (slashMatch[1]?.length ?? 0),
        end: mentionsFrom + slashMatch[0].length,
      });
    }
  }

  for (const match of prompt.matchAll(SKILL_MENTION_PATTERN)) {
    const name = match[2] ?? "";
    const skill = skills.get(name);
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    if (!skill || start < mentionsFrom) continue;
    mentions.push({ name, skill, start, end: (match.index ?? 0) + match[0].length });
  }

  const last = mentions.at(-1);
  if (!last) {
    return undefined;
  }

  // Only a natively discovered final skill gets native expansion. Earlier user-only skills
  // and non-native slash-only skills need a fallback to their raw file path.
  const nativeFinal = last.skill.nativeDispatch !== false;
  const annotated = new Set(nativeFinal ? [last.name] : []);
  let promptWithInlineSlashes = "";
  let cursor = 0;
  for (const mention of mentions) {
    promptWithInlineSlashes += `${prompt.slice(cursor, mention.start)}/${mention.name}`;
    const needsFallback =
      (mention.skill.userInvocationOnly === true || mention.skill.nativeDispatch === false) &&
      !annotated.has(mention.name);
    if (needsFallback) {
      promptWithInlineSlashes += ` [The user invoked this skill. Follow the instructions at: ${mention.skill.path}]`;
      annotated.add(mention.name);
    }
    cursor = mention.end;
  }
  promptWithInlineSlashes = `${promptWithInlineSlashes}${prompt.slice(cursor)}`.trimEnd();

  if (!nativeFinal) {
    return {
      leadingText: undefined,
      commandText: promptWithInlineSlashes,
    };
  }

  const trailing = prompt.slice(last.end);
  // Claude splits slash command names on whitespace, so separate immediate punctuation from `/name`.
  const commandSeparator = trailing.length > 0 && !/^\s/.test(trailing) ? " " : "";
  return {
    leadingText:
      prompt.slice(0, last.start).trim().length > 0 ? promptWithInlineSlashes : undefined,
    commandText: `/${last.name}${commandSeparator}${trailing}`.trimEnd(),
  };
}
