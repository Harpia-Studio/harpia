import type { WakaTimeRelayProject } from "@t3tools/contracts";

export const DEFAULT_WAKATIME_API_URL = "https://api.wakatime.com/api/v1";

/**
 * Validates and normalizes a WakaTime or self-hosted Wakapi API base URL.
 * Rejects non-HTTP(S) schemes and embedded credentials so tokens never travel in URLs.
 */
export function normalizeWakaTimeApiUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Deterministically picks the active Relay project for the current time slice using
 * weighted round-robin buckets of `rotationMinutes` each.
 */
export function selectRelayProject(
  projects: ReadonlyArray<WakaTimeRelayProject>,
  rotationMinutes: number,
  nowMs: number,
): WakaTimeRelayProject | null {
  const enabled = projects.filter((project) => project.enabled && project.weight > 0);
  if (enabled.length === 0) {
    return null;
  }
  const totalWeight = enabled.reduce((sum, project) => sum + Math.max(1, project.weight), 0);
  if (totalWeight <= 0) {
    return enabled[0] ?? null;
  }
  const safeMinutes = Math.max(1, Math.trunc(rotationMinutes));
  const bucketIndex = Math.floor(Math.max(0, nowMs) / (safeMinutes * 60_000));
  let slot = bucketIndex % totalWeight;
  for (const project of enabled) {
    const weight = Math.max(1, project.weight);
    if (slot < weight) {
      return project;
    }
    slot -= weight;
  }
  return enabled[enabled.length - 1] ?? null;
}

/** Formats seconds into a compact WakaTime-style status bar duration (e.g. `2h 14m`). */
export function formatCodingDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const totalMinutes = Math.floor(safeSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

/** Encodes a UTF-8 string to Base64 without Node-only imports. */
export function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}
