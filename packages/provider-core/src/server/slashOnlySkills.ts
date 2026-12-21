import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import {
  SKILL_MENTION_PATTERN,
  SKILL_TRAILING_BOUNDARY,
} from "@harpia/shared/composerInlineTokens";
import { SCRIPT_PUNCTUATION } from "@harpia/shared/markdownLinks";
import type { McpProviderSessionTools, SlashOnlySkillDescriptor } from "./mcpSession.ts";

export const SLASH_ONLY_SKILL_MAX_BYTES = 64 * 1024;

const FRONTMATTER_PATTERN = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??---[ \t]*(?:\r?\n|$)/;
const CONTEXT_ENVELOPE_START = '\n\n<harpia_context version="1">\n';
const CONTEXT_ENVELOPE_END = "\n</harpia_context>";
const SLASH_INVOCATION_PATTERN = new RegExp(
  `((?:^|\\s|${SCRIPT_PUNCTUATION.source}))\\/(?:skill:)?([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);
const INJECTED_SKILL_TAG_PATTERN = /<skill\s+name="([^"]+)"/gi;

export function normalizeSkillKey(name: string): string {
  return name.trim().toLowerCase();
}

export function skillMentionScanRange(
  text: string,
  mentionsFrom = 0,
): { readonly start: number; readonly end: number } {
  const start = Math.max(0, Math.min(mentionsFrom, text.length));
  let end = text.length;
  if (text.endsWith(CONTEXT_ENVELOPE_END)) {
    const envelopeStart = text.lastIndexOf(CONTEXT_ENVELOPE_START);
    if (envelopeStart >= start) {
      end = envelopeStart;
    }
  }
  return { start, end };
}

export function skillMentionScanSlice(text: string, mentionsFrom = 0): string {
  const { start, end } = skillMentionScanRange(text, mentionsFrom);
  return text.slice(start, end);
}

export function extractInvokedSkillNames(text: string, mentionsFrom = 0): ReadonlyArray<string> {
  const slice = skillMentionScanSlice(text, mentionsFrom);
  const seen = new Set<string>();
  const names: string[] = [];
  const record = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const key = normalizeSkillKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    names.push(trimmed);
  };
  for (const match of slice.matchAll(SKILL_MENTION_PATTERN)) {
    record(match[2]);
  }
  for (const match of slice.matchAll(SLASH_INVOCATION_PATTERN)) {
    record(match[2]);
  }
  return names;
}

export function stripDisabledSkillMentions(
  text: string,
  disabledSkills: ReadonlyArray<string> | undefined,
  mentionsFrom = 0,
): string {
  if (!disabledSkills || disabledSkills.length === 0) return text;
  const disabledSet = new Set(disabledSkills.map(normalizeSkillKey).filter(Boolean));
  if (disabledSet.size === 0) return text;

  const { start, end } = skillMentionScanRange(text, mentionsFrom);
  const target = text.slice(start, end);
  const withoutDollar = target.replace(
    SKILL_MENTION_PATTERN,
    (match, prefix: string, name: string) =>
      disabledSet.has(normalizeSkillKey(name)) ? `${prefix}${name}` : match,
  );
  const sanitizedTarget = withoutDollar.replace(
    SLASH_INVOCATION_PATTERN,
    (match, prefix: string, name: string) =>
      disabledSet.has(normalizeSkillKey(name)) ? `${prefix}${name}` : match,
  );
  if (sanitizedTarget === target) return text;
  return `${text.slice(0, start)}${sanitizedTarget}${text.slice(end)}`;
}

export function stripSkillFrontmatter(contents: string): string {
  return contents.replace(FRONTMATTER_PATTERN, "").trim();
}

function concatUint8Arrays(chunks: Iterable<Uint8Array>): Uint8Array {
  const parts = [...chunks];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return combined;
}

export const readSlashOnlySkillBody = Effect.fn("readSlashOnlySkillBody")(function* (
  skillPath: string,
  maxBytes: number = SLASH_ONLY_SKILL_MAX_BYTES,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem.stream(skillPath, { bytesToRead: maxBytes }).pipe(
    Stream.runCollect,
    Effect.map((chunks) =>
      new TextDecoder("utf-8", { ignoreBOM: true }).decode(concatUint8Arrays(chunks)),
    ),
    Effect.catch(() =>
      fileSystem.readFileString(skillPath).pipe(Effect.map((text) => text.slice(0, maxBytes))),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (raw === undefined) return undefined;
  const body = stripSkillFrontmatter(raw);
  return body.length > 0 ? body : undefined;
});

export function alreadyInjectedSkillKeys(
  text: string,
  options?: {
    readonly mentionsFrom?: number;
    readonly mentionSourceText?: string;
  },
): ReadonlySet<string> {
  const mentionsFrom = options?.mentionsFrom ?? 0;
  let scanText: string;
  if (options?.mentionSourceText === undefined) {
    scanText = skillMentionScanSlice(text, mentionsFrom);
  } else {
    const { start, end } = skillMentionScanRange(options.mentionSourceText, mentionsFrom);
    scanText = text;
    if (start > 0) {
      const handoffPrefix = options.mentionSourceText.slice(0, start);
      const prefixIndex = scanText.indexOf(handoffPrefix);
      if (prefixIndex !== -1) {
        scanText = `${scanText.slice(0, prefixIndex)}${scanText.slice(prefixIndex + handoffPrefix.length)}`;
      }
    }
    if (end < options.mentionSourceText.length) {
      const contextEnvelope = options.mentionSourceText.slice(end);
      const envelopeIndex = scanText.lastIndexOf(contextEnvelope);
      if (envelopeIndex !== -1) {
        scanText = `${scanText.slice(0, envelopeIndex)}${scanText.slice(envelopeIndex + contextEnvelope.length)}`;
      }
    }
  }
  const keys = new Set<string>();
  for (const match of scanText.matchAll(INJECTED_SKILL_TAG_PATTERN)) {
    const name = match[1];
    if (name) keys.add(normalizeSkillKey(name));
  }
  return keys;
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeSkillBody(body: string): string {
  return body.replace(/<(?=\/skill\b)/gi, "&lt;");
}

export function formatInjectedSkillBlocks(
  skills: ReadonlyArray<{
    readonly name: string;
    readonly body: string;
    readonly path?: string;
  }>,
): string {
  return skills
    .map((skill) => {
      const locationAttr = skill.path ? ` location="${escapeXmlAttribute(skill.path)}"` : "";
      return `<skill name="${escapeXmlAttribute(skill.name)}"${locationAttr}>\n${escapeSkillBody(skill.body)}\n</skill>`;
    })
    .join("\n\n");
}

export const expandSlashOnlySkillsInText = Effect.fn("expandSlashOnlySkillsInText")(function* (
  text: string,
  tools: Pick<McpProviderSessionTools, "disabledSkills" | "slashOnlySkills"> | undefined,
  options?: {
    readonly excludeNames?: ReadonlySet<string>;
    readonly mentionsFrom?: number;
    readonly mentionSourceText?: string;
    readonly skipDisableStrip?: boolean;
  },
): Effect.fn.Return<string, never, FileSystem.FileSystem> {
  if (!tools) return text;

  const mentionsFrom = options?.mentionsFrom ?? 0;
  const disabledSet = new Set((tools.disabledSkills ?? []).map(normalizeSkillKey).filter(Boolean));
  const sanitizedText = options?.skipDisableStrip
    ? text
    : stripDisabledSkillMentions(text, tools.disabledSkills, mentionsFrom);

  const slashOnlyList = tools.slashOnlySkills ?? [];
  if (slashOnlyList.length === 0) return sanitizedText;

  const excludedSet = new Set(
    [...(options?.excludeNames ?? [])].map(normalizeSkillKey).filter(Boolean),
  );
  const mentionSourceText = options?.mentionSourceText ?? sanitizedText;
  const existingInjected = alreadyInjectedSkillKeys(sanitizedText, {
    mentionsFrom,
    ...(options?.mentionSourceText === undefined
      ? {}
      : { mentionSourceText: options.mentionSourceText }),
  });

  const descriptorsByKey = new Map<string, SlashOnlySkillDescriptor>();
  for (const descriptor of slashOnlyList) {
    const key = normalizeSkillKey(descriptor.name);
    if (!key || !descriptor.path) continue;
    if (disabledSet.has(key) || excludedSet.has(key) || existingInjected.has(key)) continue;
    if (!descriptorsByKey.has(key)) {
      descriptorsByKey.set(key, descriptor);
    }
  }
  if (descriptorsByKey.size === 0) return sanitizedText;

  const invokedNames = extractInvokedSkillNames(mentionSourceText, mentionsFrom);
  if (invokedNames.length === 0) return sanitizedText;

  const injected: Array<{ readonly name: string; readonly body: string; readonly path: string }> =
    [];
  for (const invokedName of invokedNames) {
    const descriptor = descriptorsByKey.get(normalizeSkillKey(invokedName));
    if (!descriptor?.path) continue;
    const body = yield* readSlashOnlySkillBody(descriptor.path);
    if (body === undefined) continue;
    injected.push({ name: descriptor.name, body, path: descriptor.path });
  }

  if (injected.length === 0) return sanitizedText;
  return `${sanitizedText}\n\nThe user invoked these skills. Follow their instructions:\n\n${formatInjectedSkillBlocks(injected)}`;
});
