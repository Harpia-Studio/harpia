import { create } from 'zustand'
import type {
  HubAuthResult,
  HubConnectionProfile,
  HubCreateInviteParams,
  HubCreateUserParams,
  HubHostStartParams,
  HubHostStatus,
  HubInviteRecord,
  HubPqStatus,
  HubServerInfo,
  HubTunnelDetectionResult,
  HubUpdateUserParams,
  HubUserRecord,
  PushEvent
} from '@harpia/protocol'
import { getActiveHarpiaTransport } from '../../../../bridge/install-harpia-api'
import {
  HarpiaHubSocket,
  hubAcceptInvite,
  hubBootstrapOwner,
  hubCreateInvite,
  hubCreateUser,
  hubDeleteUser,
  hubFetchMe,
  hubListInvites,
  hubListUsers,
  hubLogin,
  hubLogout,
  hubRevokeInvite,
  hubUpdatePublicUrl,
  hubUpdateUser,
  normalizeHubUrl
} from './harpia-hub-client'

export type HubConnectionState = 'local' | 'connecting' | 'connected' | 'reconnecting' | 'error'
export type HubModalTab = 'connect' | 'host' | 'team'

type HubEventListener = (event: PushEvent) => void

let activeSocket: HarpiaHubSocket | null = null
const hubEventListeners = new Set<HubEventListener>()

export function subscribeHarpiaHubEvents(listener: HubEventListener): () => void {
  hubEventListeners.add(listener)
  return () => {
    hubEventListeners.delete(listener)
  }
}

function broadcastHubEvent(event: PushEvent): void {
  for (const fn of hubEventListeners) {
    fn(event)
  }
}

export interface HarpiaHubCollabPrefs {
  collabEnabled: boolean
  requirePqSignedAutoResume: boolean
  desktopNotifications: boolean
}

const PREFS_STORAGE_KEY = 'harpia-hub-collab-prefs:v1'

function loadCollabPrefs(): HarpiaHubCollabPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY)
    if (!raw) {
      return {
        collabEnabled: true,
        requirePqSignedAutoResume: true,
        desktopNotifications: true
      }
    }
    const parsed = JSON.parse(raw) as Partial<HarpiaHubCollabPrefs>
    return {
      collabEnabled: parsed.collabEnabled ?? true,
      requirePqSignedAutoResume: parsed.requirePqSignedAutoResume ?? true,
      desktopNotifications: parsed.desktopNotifications ?? true
    }
  } catch {
    return {
      collabEnabled: true,
      requirePqSignedAutoResume: true,
      desktopNotifications: true
    }
  }
}

function saveCollabPrefs(prefs: HarpiaHubCollabPrefs): void {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // ignore storage errors
  }
}

export interface HarpiaHubStoreState {
  initialized: boolean
  connection: HubConnectionProfile | null
  connectionState: HubConnectionState
  connectionError: string | null
  serverInfo: HubServerInfo | null
  pqStatus: HubPqStatus | null
  collabPrefs: HarpiaHubCollabPrefs
  onlineUserIds: string[]
  users: HubUserRecord[]
  invites: HubInviteRecord[]
  hostStatus: HubHostStatus | null
  tunnels: HubTunnelDetectionResult | null
  modalOpen: boolean
  modalTab: HubModalTab

  initialize: () => Promise<void>
  openModal: (tab?: HubModalTab) => void
  closeModal: () => void
  setModalTab: (tab: HubModalTab) => void
  updateCollabPrefs: (patch: Partial<HarpiaHubCollabPrefs>) => void
  refreshPqStatus: () => Promise<HubPqStatus | null>

  connectWithLogin: (
    serverUrl: string,
    identifier: string,
    password: string,
    pinnedFingerprint?: string | null
  ) => Promise<HubConnectionProfile>
  connectWithInvite: (
    serverUrl: string,
    inviteToken: string,
    name: string,
    handle: string | null,
    password: string,
    pinnedFingerprint?: string | null
  ) => Promise<HubConnectionProfile>
  bootstrapAndConnect: (
    serverUrl: string,
    hubName: string,
    name: string,
    handle: string,
    password: string
  ) => Promise<HubConnectionProfile>
  disconnect: () => Promise<void>

  refreshHostStatus: () => Promise<HubHostStatus | null>
  startLocalHost: (params: HubHostStartParams) => Promise<HubHostStatus | null>
  stopLocalHost: () => Promise<void>
  updatePublicUrl: (publicUrl: string | null) => Promise<void>
  detectTunnels: (port?: number) => Promise<HubTunnelDetectionResult | null>

  refreshTeamAdmin: () => Promise<void>
  createInvite: (params: HubCreateInviteParams) => Promise<HubInviteRecord | null>
  revokeInvite: (id: string) => Promise<void>
  createUser: (params: HubCreateUserParams) => Promise<HubUserRecord | null>
  updateUser: (params: HubUpdateUserParams) => Promise<HubUserRecord | null>
  deleteUser: (id: string) => Promise<void>
}

function formatPqConnectionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const lower = raw.toLowerCase()
  if (lower.includes('fingerprint') || lower.includes('mismatch') || lower.includes('pin')) {
    return `Security error: Hub server fingerprint verification failed (${raw}). Connection blocked to prevent MITM downgrade. Verify the Hub SHA-384 fingerprint before reconnecting.`
  }
  if (raw.trim()) {
    return `Post-Quantum Hub handshake failed (${raw}). Connection blocked instead of downgrading to classical HTTP/WS.`
  }
  return 'Post-Quantum Hub handshake failed. Connection blocked instead of downgrading to classical HTTP/WS.'
}

function buildProfile(
  serverUrl: string,
  auth: HubAuthResult,
  isLocalHost: boolean
): HubConnectionProfile {
  return {
    serverUrl: normalizeHubUrl(serverUrl),
    token: auth.token,
    hubId: auth.server.hubId,
    hubName: auth.server.name,
    userId: auth.user.id,
    userName: auth.user.name,
    userHandle: auth.user.handle,
    userRole: auth.user.role,
    isLocalHost,
    serverFingerprint: auth.server.serverFingerprint || null,
    pqSuite: auth.server.pqSuite || null,
    pqProtected: false,
    sealedInVault: false,
    connectedAtMs: Date.now()
  }
}

export const useHarpiaHubStore = create<HarpiaHubStoreState>((set, get) => {
  const attachSocket = (profile: HubConnectionProfile): void => {
    activeSocket?.close()
    activeSocket = new HarpiaHubSocket(profile.serverUrl, profile.token, {
      onStateChange: (state, error) => {
        set({
          connectionState: state,
          connectionError: error ?? null
        })
      },
      onPresence: (onlineUserIds) => {
        set({ onlineUserIds })
      },
      onEvent: (event) => {
        broadcastHubEvent(event)
      },
      onAuthRejected: (reason) => {
        set({
          connectionState: 'error',
          connectionError: reason
        })
      }
    })
  }

  const persistAndActivate = async (
    profile: HubConnectionProfile,
    pinnedFingerprint?: string | null
  ): Promise<HubConnectionProfile> => {
    const transport = getActiveHarpiaTransport()
    if (!transport) {
      activeSocket?.close()
      activeSocket = null
      const msg =
        'Local Post-Quantum transport is unavailable. Refusing insecure classical Hub connection.'
      set({
        pqStatus: null,
        connectionState: 'error',
        connectionError: msg
      })
      throw new Error(msg)
    }

    let nextProfile: HubConnectionProfile = { ...profile }
    const expectedFp = pinnedFingerprint?.trim() || profile.serverFingerprint || null

    try {
      const pqRes = await transport.call<HubPqStatus>('hub.pq.connect', {
        serverUrl: nextProfile.serverUrl,
        token: nextProfile.token,
        pinnedFingerprint: expectedFp
      })
      if (!pqRes?.pqChannelActive) {
        throw new Error('Post-Quantum channel did not activate')
      }
      set({ pqStatus: pqRes })
      nextProfile = {
        ...nextProfile,
        serverFingerprint: pqRes.serverFingerprint ?? nextProfile.serverFingerprint,
        pqSuite: pqRes.pqSuite ?? nextProfile.pqSuite,
        pqProtected: true
      }
    } catch (pqErr) {
      activeSocket?.close()
      activeSocket = null
      const msg = formatPqConnectionError(pqErr)
      set({
        pqStatus: null,
        connectionState: 'error',
        connectionError: msg
      })
      throw new Error(msg)
    }

    const savePromise = transport
      .call<HubConnectionProfile>('hub.connection.save', nextProfile)
      .then((saved) => {
        if (saved) {
          nextProfile = saved
          set({ connection: saved })
        }
      })
      .catch(() => {
        // Non-fatal in web/test environments
      })

    set({
      connection: nextProfile,
      connectionState: 'connecting',
      connectionError: null
    })
    attachSocket(nextProfile)
    await Promise.all([
      savePromise,
      hubFetchMe(nextProfile.serverUrl, nextProfile.token)
        .then((me) => {
          set({
            serverInfo: me.server,
            onlineUserIds: me.onlineUserIds
          })
        })
        .catch(() => {
          // Socket handles retries
        }),
      get().refreshTeamAdmin()
    ])
    return nextProfile
  }

  return {
    initialized: false,
    connection: null,
    connectionState: 'local',
    connectionError: null,
    serverInfo: null,
    pqStatus: null,
    collabPrefs: loadCollabPrefs(),
    onlineUserIds: [],
    users: [],
    invites: [],
    hostStatus: null,
    tunnels: null,
    modalOpen: false,
    modalTab: 'connect',

    initialize: async () => {
      if (get().initialized) return
      set({ initialized: true })
      const transport = getActiveHarpiaTransport()
      if (!transport) return

      try {
        const [saved, hostStatus, pqStatus] = await Promise.all([
          transport.call<HubConnectionProfile | null>('hub.connection.get', {}).catch(() => null),
          transport.call<HubHostStatus>('hub.host.status', {}).catch(() => null),
          transport.call<HubPqStatus>('hub.pq.status', {}).catch(() => null)
        ])
        if (hostStatus) {
          set({ hostStatus })
        }
        if (pqStatus) {
          set({ pqStatus })
        }
        if (saved && saved.serverUrl && saved.token) {
          // If the user was hosting locally and restarted Harpia Desktop, bring their local Hub back up seamlessly.
          if (saved.isLocalHost && (!hostStatus || !hostStatus.running)) {
            const restarted = await transport
              .call<HubHostStatus>('hub.host.start', {
                hubName: saved.hubName,
                ownerName: saved.userName,
                ownerHandle: saved.userHandle
              })
              .catch(() => null)
            if (restarted?.running && restarted.localUrl && restarted.autoAuth) {
              set({ hostStatus: restarted })
              const refreshed = buildProfile(restarted.localUrl, restarted.autoAuth, true)
              await persistAndActivate(refreshed, saved.serverFingerprint)
              return
            }
          }
          set({ connection: saved, connectionState: 'connecting', connectionError: null })
          let verifiedProfile: HubConnectionProfile = saved
          try {
            const pqConnected = await transport.call<HubPqStatus>('hub.pq.connect', {
              serverUrl: saved.serverUrl,
              token: saved.token,
              pinnedFingerprint: saved.serverFingerprint ?? null
            })
            if (!pqConnected?.pqChannelActive) {
              throw new Error('Post-Quantum channel did not activate')
            }
            verifiedProfile = {
              ...saved,
              pqProtected: true,
              pqSuite: pqConnected.pqSuite ?? saved.pqSuite,
              serverFingerprint: pqConnected.serverFingerprint ?? saved.serverFingerprint
            }
            set({
              pqStatus: pqConnected,
              connection: verifiedProfile,
              connectionError: null
            })
          } catch (pqErr) {
            activeSocket?.close()
            activeSocket = null
            set({
              pqStatus: null,
              connection: { ...saved, pqProtected: false },
              connectionState: 'error',
              connectionError: formatPqConnectionError(pqErr)
            })
            return
          }
          attachSocket(verifiedProfile)
          await Promise.all([
            hubFetchMe(verifiedProfile.serverUrl, verifiedProfile.token)
              .then((me) => {
                set({ serverInfo: me.server, onlineUserIds: me.onlineUserIds })
              })
              .catch((err) => {
                set({
                  connectionError:
                    err instanceof Error ? err.message : 'Could not reach Harpia Hub Server'
                })
              }),
            get().refreshTeamAdmin()
          ])
        }
      } catch {
        // Stay in local-only mode gracefully
      }
    },

    openModal: (tab) =>
      set((s) => ({
        modalOpen: true,
        modalTab:
          tab ??
          (s.connection && (s.connection.userRole === 'owner' || s.connection.userRole === 'admin')
            ? 'team'
            : 'connect')
      })),
    closeModal: () => set({ modalOpen: false }),
    setModalTab: (tab) => set({ modalTab: tab }),
    updateCollabPrefs: (patch) =>
      set((s) => {
        const next = { ...s.collabPrefs, ...patch }
        saveCollabPrefs(next)
        return { collabPrefs: next }
      }),
    refreshPqStatus: async () => {
      const transport = getActiveHarpiaTransport()
      if (!transport) return null
      const st = await transport.call<HubPqStatus>('hub.pq.status', {}).catch(() => null)
      if (st) set({ pqStatus: st })
      return st
    },

    connectWithLogin: async (serverUrl, identifier, password, pinnedFingerprint) => {
      const normalized = normalizeHubUrl(serverUrl)
      const auth = await hubLogin(normalized, {
        identifier: identifier.trim(),
        password,
        deviceName: 'Harpia Desktop'
      })
      const profile = buildProfile(normalized, auth, false)
      set({ serverInfo: auth.server })
      return persistAndActivate(profile, pinnedFingerprint)
    },

    connectWithInvite: async (
      serverUrl,
      inviteToken,
      name,
      handle,
      password,
      pinnedFingerprint
    ) => {
      const normalized = normalizeHubUrl(serverUrl)
      const auth = await hubAcceptInvite(normalized, {
        inviteToken: inviteToken.trim(),
        name: name.trim(),
        handle: handle?.trim() || null,
        email: null,
        password,
        deviceName: 'Harpia Desktop'
      })
      const profile = buildProfile(normalized, auth, false)
      set({ serverInfo: auth.server })
      return persistAndActivate(profile, pinnedFingerprint)
    },

    bootstrapAndConnect: async (serverUrl, hubName, name, handle, password) => {
      const normalized = normalizeHubUrl(serverUrl)
      const auth = await hubBootstrapOwner(normalized, {
        hubName: hubName.trim() || null,
        name: name.trim(),
        handle: handle.trim(),
        email: null,
        password,
        deviceName: 'Harpia Desktop'
      })
      const profile = buildProfile(normalized, auth, false)
      set({ serverInfo: auth.server })
      return persistAndActivate(profile)
    },

    disconnect: async () => {
      const conn = get().connection
      activeSocket?.close()
      activeSocket = null
      if (conn) {
        void hubLogout(conn.serverUrl, conn.token).catch(() => {})
      }
      const transport = getActiveHarpiaTransport()
      if (transport) {
        await transport.call('hub.pq.disconnect', {}).catch(() => {})
        await transport.call('hub.connection.clear', {}).catch(() => {})
        const st = await transport.call<HubPqStatus>('hub.pq.status', {}).catch(() => null)
        if (st) set({ pqStatus: st })
      }
      set({
        connection: null,
        connectionState: 'local',
        connectionError: null,
        serverInfo: null,
        onlineUserIds: [],
        users: [],
        invites: []
      })
    },

    refreshHostStatus: async () => {
      const transport = getActiveHarpiaTransport()
      if (!transport) return null
      const st = await transport.call<HubHostStatus>('hub.host.status', {})
      set({ hostStatus: st })
      return st
    },

    startLocalHost: async (params) => {
      const transport = getActiveHarpiaTransport()
      if (!transport) {
        throw new Error('Local Harpia runtime unavailable')
      }
      const st = await transport.call<HubHostStatus>('hub.host.start', params)
      set({ hostStatus: st })
      if (st.running && st.localUrl && st.autoAuth) {
        const profile = buildProfile(st.localUrl, st.autoAuth, true)
        set({ serverInfo: st.autoAuth.server })
        await persistAndActivate(profile)
      }
      void get().detectTunnels()
      return st
    },

    stopLocalHost: async () => {
      const transport = getActiveHarpiaTransport()
      if (!transport) return
      const wasLocal = get().connection?.isLocalHost === true
      if (wasLocal) {
        await get().disconnect()
      }
      const st = await transport.call<HubHostStatus>('hub.host.stop', {})
      set({ hostStatus: st })
    },

    updatePublicUrl: async (publicUrl) => {
      const transport = getActiveHarpiaTransport()
      const conn = get().connection
      const host = get().hostStatus
      if (host?.running && transport) {
        const updatedHost = await transport.call<HubHostStatus>('hub.host.updatePublicUrl', {
          publicUrl
        })
        set({ hostStatus: updatedHost })
      }
      if (conn) {
        const info = await hubUpdatePublicUrl(conn.serverUrl, conn.token, publicUrl)
        set({ serverInfo: info })
        await get().refreshTeamAdmin()
      }
    },

    detectTunnels: async (port) => {
      const transport = getActiveHarpiaTransport()
      if (!transport) return null
      const res = await transport.call<HubTunnelDetectionResult>('hub.host.detectTunnels', {
        port: port ?? null
      })
      set({ tunnels: res })
      return res
    },

    refreshTeamAdmin: async () => {
      const conn = get().connection
      if (!conn) return
      try {
        const isAdmin = conn.userRole === 'owner' || conn.userRole === 'admin'
        const [users, invites] = await Promise.all([
          hubListUsers(conn.serverUrl, conn.token),
          isAdmin ? hubListInvites(conn.serverUrl, conn.token) : Promise.resolve(null)
        ])
        if (invites !== null) {
          set({ users, invites })
        } else {
          set({ users })
        }
      } catch {
        // Non-fatal
      }
    },

    createInvite: async (params) => {
      const conn = get().connection
      if (!conn) return null
      const invite = await hubCreateInvite(conn.serverUrl, conn.token, params)
      set((s) => ({ invites: [invite, ...s.invites] }))
      return invite
    },

    revokeInvite: async (id) => {
      const conn = get().connection
      if (!conn) return
      await hubRevokeInvite(conn.serverUrl, conn.token, id)
      set((s) => ({
        invites: s.invites.map((inv) => (inv.id === id ? { ...inv, revoked: true } : inv))
      }))
    },

    createUser: async (params) => {
      const conn = get().connection
      if (!conn) return null
      const user = await hubCreateUser(conn.serverUrl, conn.token, params)
      set((s) => ({ users: [...s.users, user] }))
      return user
    },

    updateUser: async (params) => {
      const conn = get().connection
      if (!conn) return null
      const updated = await hubUpdateUser(conn.serverUrl, conn.token, params)
      set((s) => ({ users: s.users.map((u) => (u.id === updated.id ? updated : u)) }))
      return updated
    },

    deleteUser: async (id) => {
      const conn = get().connection
      if (!conn) return
      await hubDeleteUser(conn.serverUrl, conn.token, id)
      set((s) => ({ users: s.users.filter((u) => u.id !== id) }))
    }
  }
})
