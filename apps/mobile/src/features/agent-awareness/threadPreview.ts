import type { OrchestrationV2LatestVisibleMessageSummary } from "@harpia/contracts";

/**
 * Collapses markdown and whitespace from the latest visible message into a clean,
 * single-paragraph preview for Home triage cards and expanded notification bodies.
 */
export function formatThreadMessagePreview(
  message: OrchestrationV2LatestVisibleMessageSummary | null | undefined,
  maxLength = 160,
): string | null {
  if (!message || message.role !== "assistant") return null;
  const raw = message.text.trim();
  if (raw.length === 0) return null;

  const cleaned = raw
    // Strip fenced code blocks down to a short inline placeholder or inner single line.
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, (_match, body: string) => {
      const firstLine = body
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      return firstLine ? firstLine : "";
    })
    // Convert markdown links [label](url) -> label.
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Strip inline code ticks, headings, blockquotes, list bullets, emphasis markers.
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length === 0) return null;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
