const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export const HARPIA_WEB_AUTH_TOKEN_KEY = "harpia.web.authToken";
export const HARPIA_WEB_WS_URL_KEY = "harpia.web.wsUrl";

export interface LocationLike {
  protocol: string;
  host: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function readStoredAuthToken(storage: StorageLike | null = getDefaultStorage()): string | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(HARPIA_WEB_AUTH_TOKEN_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function storeAuthToken(token: string, storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage) return;
  try {
    const trimmed = token.trim();
    if (trimmed) {
      storage.setItem(HARPIA_WEB_AUTH_TOKEN_KEY, trimmed);
    } else {
      storage.removeItem(HARPIA_WEB_AUTH_TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function clearStoredAuthToken(storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(HARPIA_WEB_AUTH_TOKEN_KEY);
  } catch {
    // Ignore storage access failures.
  }
}

export function defaultWsUrlFromLocation(loc: LocationLike = window.location): string {
  const protocol = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${loc.host}/ws`;
}

export function resolveSafeWsUrl(
  candidate: string | undefined,
  loc: LocationLike = window.location
): string | undefined {
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    const isSameOrigin = parsed.host === loc.host;
    const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname);
    if (!isSameOrigin && !isLoopback) return undefined;
    if (loc.protocol === "https:" && parsed.protocol === "ws:" && !isLoopback) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function resolveConnectWsUrl(
  candidate: string | undefined,
  loc: LocationLike = window.location
): { ok: true; wsUrl: string } | { ok: false; error: string } {
  const trimmed = candidate?.trim() ?? "";
  if (!trimmed) {
    return { ok: false, error: "Enter a WebSocket URL (e.g. ws://127.0.0.1:4173/ws)." };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return { ok: false, error: "Endpoint must start with ws:// or wss://." };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: "Do not embed credentials in the WebSocket URL." };
    }
    const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname);
    if (loc.protocol === "https:" && parsed.protocol === "ws:" && !isLoopback) {
      return { ok: false, error: "Use wss:// when connecting from an HTTPS origin." };
    }
    return { ok: true, wsUrl: parsed.toString() };
  } catch {
    return { ok: false, error: "Enter a valid WebSocket URL (e.g. ws://127.0.0.1:4173/ws)." };
  }
}

export function wsUrlToTicketHttpUrl(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  parsed.pathname = "/api/auth/ws-ticket";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function appendWsTicket(wsUrl: string, ticket: string): string {
  const parsed = new URL(wsUrl);
  parsed.searchParams.set("ticket", ticket);
  return parsed.toString();
}

export type WsAuthProbeResult =
  | { status: "ready"; wsUrl: string; authRequired: boolean }
  | { status: "auth-required"; error: string | null }
  | { status: "error"; error: string };

export interface ProbeWsConnectionOptions {
  baseWsUrl: string;
  token?: string | null;
  explicitSubmit?: boolean;
  fetchImpl?: typeof fetch;
}

export async function probeAndAcquireWsConnection(
  options: ProbeWsConnectionOptions
): Promise<WsAuthProbeResult> {
  const { baseWsUrl, explicitSubmit = false } = options;
  const trimmedToken = options.token?.trim() || null;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  if (typeof fetchFn !== "function") {
    return { status: "ready", wsUrl: baseWsUrl, authRequired: false };
  }

  let ticketUrl: string;
  try {
    ticketUrl = wsUrlToTicketHttpUrl(baseWsUrl);
  } catch {
    return { status: "error", error: "Invalid server WebSocket URL." };
  }

  const headers: Record<string, string> = {};
  if (trimmedToken) {
    headers.Authorization = `Bearer ${trimmedToken}`;
  }

  try {
    const response = await fetchFn(ticketUrl, {
      method: "POST",
      headers,
      credentials: "same-origin",
    });

    if (response.status === 401) {
      return {
        status: "auth-required",
        error: trimmedToken
          ? "Invalid access token. Check HARPIA_AUTH_TOKEN on the server and try again."
          : null,
      };
    }

    if (response.ok) {
      if (!trimmedToken) {
        return { status: "ready", wsUrl: baseWsUrl, authRequired: false };
      }
      const data = (await response.json().catch(() => null)) as { ticket?: unknown } | null;
      const ticket = typeof data?.ticket === "string" ? data.ticket.trim() : "";
      if (!ticket) {
        return {
          status: "auth-required",
          error: "Server did not return a valid WebSocket ticket.",
        };
      }
      return {
        status: "ready",
        wsUrl: appendWsTicket(baseWsUrl, ticket),
        authRequired: true,
      };
    }

    if ((response.status === 404 || response.status === 405) && !explicitSubmit && !trimmedToken) {
      return { status: "ready", wsUrl: baseWsUrl, authRequired: false };
    }

    return {
      status: "error",
      error: `Server rejected authentication request (HTTP ${response.status}).`,
    };
  } catch {
    if (explicitSubmit) {
      return {
        status: "error",
        error: "Could not reach the Harpia server. Verify that harpia serve is running.",
      };
    }
    if (trimmedToken) {
      return {
        status: "auth-required",
        error: "Could not reach the Harpia server to verify your token.",
      };
    }
    return { status: "ready", wsUrl: baseWsUrl, authRequired: false };
  }
}
