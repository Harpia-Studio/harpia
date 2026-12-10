import type {
  HubAcceptInviteParams,
  HubAuthResult,
  HubBootstrapParams,
  HubCreateInviteParams,
  HubCreateUserParams,
  HubInviteRecord,
  HubLoginParams,
  HubServerInfo,
  HubUpdateUserParams,
  HubUserRecord,
  PushEvent,
  RpcResponse
} from '@harpia/protocol'

export interface ParsedJoinInput {
  serverUrl: string | null
  inviteToken: string | null
  serverFingerprint: string | null
}

/**
 * Normalizes a Hub server URL (`https://...` or `http://...`, no trailing slash).
 */
export function normalizeHubUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (trimmed.startsWith('localhost') || trimmed.startsWith('127.0.0.1') || /^100\.\d+/.test(trimmed)) {
    return `http://${trimmed}`
  }
  return `https://${trimmed}`
}

/**
 * Parses any of:
 * - `harpia-hub://join?url=https%3A%2F%2Fhub.example.com&token=hi_...&fp=sha384%3A...`
 * - `https://hub.example.com/hub/join/hi_...?fp=sha384%3A...`
 * - `https://hub.example.com`
 */
export function parseHubJoinInput(raw: string): ParsedJoinInput {
  const trimmed = raw.trim()
  if (!trimmed) return { serverUrl: null, inviteToken: null, serverFingerprint: null }

  if (trimmed.toLowerCase().startsWith('harpia-hub://')) {
    try {
      const parsed = new URL(trimmed)
      const urlParam = parsed.searchParams.get('url')
      const tokenParam = parsed.searchParams.get('token')
      const fpParam = parsed.searchParams.get('fp')
      return {
        serverUrl: urlParam ? normalizeHubUrl(urlParam) : null,
        inviteToken: tokenParam?.trim() || null,
        serverFingerprint: fpParam?.trim() || null
      }
    } catch {
      return { serverUrl: null, inviteToken: null, serverFingerprint: null }
    }
  }

  const joinPathMatch = trimmed.match(/^(https?:\/\/[^/?#]+)\/hub\/join\/([^/?#]+)/i)
  if (joinPathMatch) {
    let fp: string | null = null
    try {
      const parsed = new URL(trimmed)
      fp = parsed.searchParams.get('fp')?.trim() || null
    } catch {
      fp = null
    }
    return {
      serverUrl: normalizeHubUrl(joinPathMatch[1]),
      inviteToken: decodeURIComponent(joinPathMatch[2]).trim(),
      serverFingerprint: fp
    }
  }

  if (trimmed.startsWith('hi_') && !trimmed.includes('://')) {
    return { serverUrl: null, inviteToken: trimmed, serverFingerprint: null }
  }

  return { serverUrl: normalizeHubUrl(trimmed), inviteToken: null, serverFingerprint: null }
}

async function hubFetch<T>(
  serverUrl: string,
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    token?: string | null
    body?: unknown
  } = {}
): Promise<T> {
  const base = normalizeHubUrl(serverUrl)
  if (!base) {
    throw new Error('Server URL is required')
  }
  const headers: Record<string, string> = {}
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  const resp = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  })
  const text = await resp.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!resp.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : null) ?? `Harpia Hub request failed (${resp.status})`
    throw new Error(errMsg)
  }
  return parsed as T
}

export function fetchHubServerInfo(serverUrl: string): Promise<HubServerInfo> {
  return hubFetch<HubServerInfo>(serverUrl, '/api/hub/v1/info')
}

export function hubBootstrapOwner(
  serverUrl: string,
  params: HubBootstrapParams
): Promise<HubAuthResult> {
  return hubFetch<HubAuthResult>(serverUrl, '/api/hub/v1/auth/bootstrap', {
    method: 'POST',
    body: params
  })
}

export function hubLogin(serverUrl: string, params: HubLoginParams): Promise<HubAuthResult> {
  return hubFetch<HubAuthResult>(serverUrl, '/api/hub/v1/auth/login', {
    method: 'POST',
    body: params
  })
}

export function hubAcceptInvite(
  serverUrl: string,
  params: HubAcceptInviteParams
): Promise<HubAuthResult> {
  return hubFetch<HubAuthResult>(serverUrl, '/api/hub/v1/auth/accept-invite', {
    method: 'POST',
    body: params
  })
}

export function hubLogout(serverUrl: string, token: string): Promise<{ ok: boolean }> {
  return hubFetch<{ ok: boolean }>(serverUrl, '/api/hub/v1/auth/logout', {
    method: 'POST',
    token
  })
}

export function hubFetchMe(
  serverUrl: string,
  token: string
): Promise<{ user: HubUserRecord; server: HubServerInfo; onlineUserIds: string[] }> {
  return hubFetch(serverUrl, '/api/hub/v1/auth/me', { token })
}

export function hubListUsers(serverUrl: string, token: string): Promise<HubUserRecord[]> {
  return hubFetch<HubUserRecord[]>(serverUrl, '/api/hub/v1/users', { token })
}

export function hubCreateUser(
  serverUrl: string,
  token: string,
  params: HubCreateUserParams
): Promise<HubUserRecord> {
  return hubFetch<HubUserRecord>(serverUrl, '/api/hub/v1/users', {
    method: 'POST',
    token,
    body: params
  })
}

export function hubUpdateUser(
  serverUrl: string,
  token: string,
  params: HubUpdateUserParams
): Promise<HubUserRecord> {
  const { id, ...rest } = params
  return hubFetch<HubUserRecord>(serverUrl, `/api/hub/v1/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    token,
    body: rest
  })
}

export function hubDeleteUser(
  serverUrl: string,
  token: string,
  id: string
): Promise<{ deleted: boolean }> {
  return hubFetch<{ deleted: boolean }>(serverUrl, `/api/hub/v1/users/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token
  })
}

export function hubListInvites(serverUrl: string, token: string): Promise<HubInviteRecord[]> {
  return hubFetch<HubInviteRecord[]>(serverUrl, '/api/hub/v1/invites', { token })
}

export function hubCreateInvite(
  serverUrl: string,
  token: string,
  params: HubCreateInviteParams
): Promise<HubInviteRecord> {
  return hubFetch<HubInviteRecord>(serverUrl, '/api/hub/v1/invites', {
    method: 'POST',
    token,
    body: params
  })
}

export function hubRevokeInvite(
  serverUrl: string,
  token: string,
  id: string
): Promise<{ revoked: boolean }> {
  return hubFetch<{ revoked: boolean }>(serverUrl, `/api/hub/v1/invites/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token
  })
}

export function hubUpdatePublicUrl(
  serverUrl: string,
  token: string,
  publicUrl: string | null
): Promise<HubServerInfo> {
  return hubFetch<HubServerInfo>(serverUrl, '/api/hub/v1/settings/public-url', {
    method: 'PATCH',
    token,
    body: { publicUrl }
  })
}

let rpcSeq = 1
export async function callHubCollabRpc<T>(
  serverUrl: string,
  token: string,
  method: string,
  params: unknown = {}
): Promise<T> {
  rpcSeq += 1
  const resp = await hubFetch<RpcResponse>(serverUrl, '/api/hub/v1/collab/rpc', {
    method: 'POST',
    token,
    body: {
      id: `hub-rpc-${rpcSeq}`,
      method,
      params,
      target: null
    }
  })
  if (!resp.ok) {
    throw new Error(resp.error?.message ?? `Hub RPC ${method} failed`)
  }
  return resp.result as T
}

export interface HubSocketCallbacks {
  onStateChange: (state: 'connecting' | 'connected' | 'reconnecting' | 'error', error?: string) => void
  onPresence: (onlineUserIds: string[]) => void
  onEvent: (event: PushEvent) => void
  onAuthRejected: (reason: string) => void
}

/**
 * Resilient WebSocket client for real-time Harpia Hub sync & presence.
 * Sends bearer token in the first JSON frame (never in URL query string).
 */
export class HarpiaHubSocket {
  private readonly wsUrl: string
  private readonly token: string
  private readonly callbacks: HubSocketCallbacks
  private socket: WebSocket | null = null
  private closed = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null

  constructor(serverUrl: string, token: string, callbacks: HubSocketCallbacks) {
    const normalized = normalizeHubUrl(serverUrl)
    const wsBase = normalized.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')
    this.wsUrl = `${wsBase}/api/hub/v1/ws`
    this.token = token
    this.callbacks = callbacks
    this.connect()
  }

  private connect(): void {
    if (this.closed) return
    this.callbacks.onStateChange(this.reconnectAttempts === 0 ? 'connecting' : 'reconnecting')
    try {
      const ws = new WebSocket(this.wsUrl)
      this.socket = ws

      ws.onopen = () => {
        if (this.closed) {
          ws.close()
          return
        }
        ws.send(JSON.stringify({ type: 'auth', token: this.token }))
      }

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>
        } catch {
          return
        }

        if (msg.type === 'auth_ok') {
          this.reconnectAttempts = 0
          this.callbacks.onStateChange('connected')
          if (Array.isArray(msg.onlineUserIds)) {
            this.callbacks.onPresence(msg.onlineUserIds.map(String))
          }
          this.startPing()
          return
        }

        if (msg.type === 'auth_error') {
          this.closed = true
          this.clearTimers()
          ws.close()
          this.callbacks.onAuthRejected(String(msg.error ?? 'Authentication rejected'))
          return
        }

        if (msg.event && typeof msg.event === 'object') {
          const event = msg.event as PushEvent
          if (event.topic === 'hub.presence') {
            const payload = event.payload as { onlineUserIds?: string[] }
            if (Array.isArray(payload?.onlineUserIds)) {
              this.callbacks.onPresence(payload.onlineUserIds.map(String))
            }
          }
          this.callbacks.onEvent(event)
        }
      }

      ws.onerror = () => {
        // onclose handles reconnect backoff cleanly
      }

      ws.onclose = () => {
        this.clearTimers()
        this.socket = null
        if (this.closed) return
        this.reconnectAttempts += 1
        const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempts - 1, 4)))
        this.callbacks.onStateChange('reconnecting')
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null
          this.connect()
        }, delayMs)
      }
    } catch (err) {
      this.callbacks.onStateChange('error', err instanceof Error ? err.message : String(err))
    }
  }

  private startPing(): void {
    this.clearPing()
    this.pingTimer = setInterval(() => {
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.socket.send(JSON.stringify({ type: 'ping' }))
      }
    }, 25_000)
  }

  private clearPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private clearTimers(): void {
    this.clearPing()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  close(): void {
    this.closed = true
    this.clearTimers()
    if (this.socket) {
      try {
        this.socket.close()
      } catch {
        // ignore
      }
      this.socket = null
    }
  }
}
