import type { ThreadIssueLink } from "@harpia/contracts";

const MAX_FALLBACK_SUMMARY_LENGTH = 56;
const MULTI_LINEAR_SUMMARY_INSTRUCTION =
  "Write ONLY a single short thread title (3 to 7 words) that summarizes the combined work across these linked Linear tasks. Do not include issue IDs (like BID-123), prefixes, quotes, or leading punctuation.";

export function linearIssuesOf(
  issues: ReadonlyArray<ThreadIssueLink> | undefined,
): ReadonlyArray<ThreadIssueLink> {
  if (issues === undefined || issues.length === 0) return [];
  return issues.filter((issue) => issue.tracker === "linear");
}

export function formatSingleLinearThreadTitle(issue: ThreadIssueLink): string {
  return issue.title.trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLeadingIssuePrefixes(
  summary: string,
  issues: ReadonlyArray<ThreadIssueLink>,
): string {
  let cleaned = summary
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
  const keyPattern = issues
    .map((issue) => escapeRegExp(issue.displayKey.trim()))
    .filter((key) => key.length > 0)
    .join("|");
  if (keyPattern.length > 0) {
    const leadingKeys = new RegExp(`^(?:(?:${keyPattern})(?:\\s*[,&+/]\\s*|\\s+))+`, "i");
    cleaned = cleaned.replace(leadingKeys, "").trim();
  }
  return cleaned.replace(/^[-–—:|•]+\s*/, "").trim();
}

function trimToWords(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  const slice = normalized.slice(0, maxLength);
  const lastSpace = slice.lastIndexOf(" ");
  return (lastSpace >= 12 ? slice.slice(0, lastSpace) : slice).trim();
}

export function fallbackLinearSummary(issues: ReadonlyArray<ThreadIssueLink>): string {
  const titles = issues.map((issue) => issue.title.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (titles.length === 0) return "Multiple tasks";
  if (titles.length === 2) {
    const combined = `${titles[0]} & ${titles[1]}`;
    if (combined.length <= MAX_FALLBACK_SUMMARY_LENGTH) return combined;
    const perTitle = Math.floor((MAX_FALLBACK_SUMMARY_LENGTH - 3) / 2);
    return `${trimToWords(titles[0]!, perTitle)} & ${trimToWords(titles[1]!, perTitle)}`;
  }
  return trimToWords(titles.join(", "), MAX_FALLBACK_SUMMARY_LENGTH);
}

export function formatMultiLinearThreadTitle(
  issues: ReadonlyArray<ThreadIssueLink>,
  summary?: string,
): string {
  const cleaned = summary === undefined ? "" : stripLeadingIssuePrefixes(summary, issues);
  return cleaned.length > 0 ? cleaned : fallbackLinearSummary(issues);
}

export function formatLinearIssuesPromptContext(issues: ReadonlyArray<ThreadIssueLink>): string {
  return ["Linked Linear tasks:", ...issues.map((issue) => `- ${issue.title.trim()}`)].join("\n");
}

export function multiLinearTitleInstructions(existingInstructions: string | undefined): string {
  const extra = existingInstructions?.trim();
  return extra ? `${MULTI_LINEAR_SUMMARY_INSTRUCTION}\n${extra}` : MULTI_LINEAR_SUMMARY_INSTRUCTION;
}
