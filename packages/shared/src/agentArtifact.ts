import * as Predicate from "effect/Predicate";

export const AGENT_ARTIFACT_OUTPUT_KEY = "__harpiaArtifact";

export type AgentArtifactCardData = {
  callId: string;
  path: string;
  fileName: string;
  summary: string;
  requestFeedback: boolean;
  contentPreview?: string;
  errorMessage?: string;
  state: "running" | "completed" | "failed";
};

const MAX_CONTENT_PREVIEW_CHARS = 4096;
const MAX_ERROR_MESSAGE_CHARS = 512;

function normalizeArtifactState(
  rawStatus: unknown,
  output: unknown,
): "running" | "completed" | "failed" {
  const isError =
    Predicate.isObject(output) &&
    (output.isError === true || output.is_error === true || output.error != null);
  if (isError) return "failed";
  const s = String(rawStatus ?? "")
    .trim()
    .toLowerCase();
  if (
    s === "failed" ||
    s === "error" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "interrupted"
  ) {
    return "failed";
  }
  if (s === "in_progress" || s === "running" || s === "pending" || s === "waiting") {
    return "running";
  }
  return "completed";
}

function extractErrorMessage(output: unknown): string | undefined {
  if (typeof output === "string") {
    const trimmed = output.trim();
    return trimmed ? trimmed.slice(0, MAX_ERROR_MESSAGE_CHARS) : undefined;
  }
  if (Predicate.isObject(output)) {
    for (const candidate of [output.error, output.message, output.output, output.text]) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim().slice(0, MAX_ERROR_MESSAGE_CHARS);
      }
    }
    if (Array.isArray(output.content)) {
      const joined = output.content
        .map((block) =>
          Predicate.isObject(block) && typeof block.text === "string" ? block.text : "",
        )
        .filter((s) => s.length > 0)
        .join("\n")
        .trim();
      if (joined) return joined.slice(0, MAX_ERROR_MESSAGE_CHARS);
    }
  }
  return undefined;
}

function extractFileName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export function readAgentArtifactData(
  raw: unknown,
  fallback?: { callId?: string; status?: string; output?: unknown },
): AgentArtifactCardData | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const path = typeof raw.path === "string" && raw.path.trim() ? raw.path.trim() : "";
  if (!summary || !path) return undefined;

  const fileName =
    typeof raw.fileName === "string" && raw.fileName.trim()
      ? raw.fileName.trim()
      : extractFileName(path);
  const callId =
    (typeof raw.callId === "string" && raw.callId.trim()) ||
    fallback?.callId ||
    `artifact-${fileName}`;
  const rawState =
    raw.state !== undefined ? normalizeArtifactState(raw.state, fallback?.output) : undefined;
  const fallbackState =
    fallback?.status !== undefined
      ? normalizeArtifactState(fallback.status, fallback.output)
      : undefined;
  let state: "running" | "completed" | "failed" =
    rawState ?? fallbackState ?? normalizeArtifactState(undefined, fallback?.output);
  if (fallbackState === "failed") {
    state = "failed";
  } else if (state === "running" && fallbackState === "completed") {
    state = "completed";
  }
  const contentPreview =
    typeof raw.contentPreview === "string" && raw.contentPreview
      ? raw.contentPreview.slice(0, MAX_CONTENT_PREVIEW_CHARS)
      : undefined;
  const errorMessage =
    typeof raw.errorMessage === "string" && raw.errorMessage.trim()
      ? raw.errorMessage.trim().slice(0, MAX_ERROR_MESSAGE_CHARS)
      : state === "failed"
        ? extractErrorMessage(fallback?.output)
        : undefined;

  return {
    callId,
    path,
    fileName,
    summary,
    requestFeedback: raw.requestFeedback === true,
    ...(contentPreview !== undefined ? { contentPreview } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    state,
  };
}

function findStructuredArtifact(value: unknown): unknown {
  if (!Predicate.isObject(value) || Array.isArray(value)) return undefined;
  if (
    Object.hasOwn(value, AGENT_ARTIFACT_OUTPUT_KEY) &&
    Predicate.isObject(value[AGENT_ARTIFACT_OUTPUT_KEY])
  ) {
    return value[AGENT_ARTIFACT_OUTPUT_KEY];
  }
  return undefined;
}

export function buildAgentArtifactFromInput(item: {
  readonly id: string;
  readonly toolName?: string | null | undefined;
  readonly status: string;
  readonly input?: unknown;
  readonly output?: unknown;
}): AgentArtifactCardData | undefined {
  if (!Predicate.isObject(item.input)) return undefined;
  const meta = item.input.ArtifactMetadata;
  if (!Predicate.isObject(meta)) return undefined;
  if (meta.UserFacing === false) return undefined;
  const summary = typeof meta.Summary === "string" ? meta.Summary.trim() : "";
  if (!summary) return undefined;

  const rawPath = String(
    item.input.Path ?? item.input.TargetFile ?? item.input.path ?? "artifact.md",
  );
  const fileName = extractFileName(rawPath);
  const rawContent =
    typeof item.input.Content === "string"
      ? item.input.Content
      : typeof item.input.CodeContent === "string"
        ? item.input.CodeContent
        : typeof item.input.Replacement === "string"
          ? item.input.Replacement
          : typeof item.input.ReplacementContent === "string"
            ? item.input.ReplacementContent
            : undefined;

  const state = normalizeArtifactState(item.status, item.output);
  const errorMessage = state === "failed" ? extractErrorMessage(item.output) : undefined;

  return {
    callId: item.id || `artifact-${fileName}`,
    path: rawPath,
    fileName,
    summary,
    requestFeedback: meta.RequestFeedback === true,
    ...(rawContent ? { contentPreview: rawContent.slice(0, MAX_CONTENT_PREVIEW_CHARS) } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    state,
  };
}

export function agentArtifactFromToolItem(item: {
  readonly id: string;
  readonly toolName?: string | null | undefined;
  readonly status: string;
  readonly input?: unknown;
  readonly output?: unknown;
}): AgentArtifactCardData | undefined {
  const structured = findStructuredArtifact(item.output);
  if (structured === undefined) return undefined;
  return readAgentArtifactData(structured, {
    callId: item.id,
    status: item.status,
    output: item.output,
  });
}
