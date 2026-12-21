import type { CollabHostStatus, CollabStatusSnapshot } from "@harpia/contracts";

export type CollabConnectionViewMode = "connected-local" | "connected-remote" | "disconnected";

export function normalizeCollabUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname === "localhost" ? "127.0.0.1" : parsed.hostname.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : "";
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${hostname}${port}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

export function isConnectedToLocalHost(
  status: CollabStatusSnapshot | null,
  hostStatus: CollabHostStatus | null,
): boolean {
  if (!status?.connected || !status.serverUrl || !hostStatus?.running) {
    return false;
  }
  const normalizedConnected = normalizeCollabUrl(status.serverUrl);
  if (!normalizedConnected) return false;

  const hostCandidates = [
    hostStatus.localUrl,
    hostStatus.publicUrl,
    hostStatus.lanUrl,
    hostStatus.tailscaleUrl,
    hostStatus.ngrokUrl,
  ];

  return hostCandidates.some(
    (candidate) => candidate !== null && normalizeCollabUrl(candidate) === normalizedConnected,
  );
}

export function resolveCollabViewMode(
  status: CollabStatusSnapshot | null,
  hostStatus: CollabHostStatus | null,
): CollabConnectionViewMode {
  if (!status?.connected) {
    return "disconnected";
  }
  return isConnectedToLocalHost(status, hostStatus) ? "connected-local" : "connected-remote";
}

export function formatServerHostLabel(serverUrl: string | null | undefined): string {
  if (!serverUrl) return "";
  try {
    const parsed = new URL(serverUrl);
    return parsed.host || serverUrl;
  } catch {
    return serverUrl;
  }
}

export function parseCollabInviteUri(
  raw: string,
): { readonly serverUrl: string | null; readonly token: string | null } | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("harpia-collab://")) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    return {
      serverUrl: parsed.searchParams.get("server")?.trim() || null,
      token: parsed.searchParams.get("token")?.trim() || null,
    };
  } catch {
    return null;
  }
}
