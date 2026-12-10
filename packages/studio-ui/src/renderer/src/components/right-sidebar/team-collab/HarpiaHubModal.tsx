import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  Copy,
  Globe,
  KeyRound,
  Link2,
  LogOut,
  Play,
  Plus,
  RefreshCw,
  Server,
  Shield,
  Square,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import { toast } from 'sonner'
import type { HubServerInfo, HubUserRole } from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import {
  fetchHubServerInfo,
  normalizeHubUrl,
  parseHubJoinInput
} from '@/store/hub/harpia-hub-client'
import { useHarpiaHubStore } from '@/store/hub/harpia-hub-store'

type ConnectSubMode = 'invite' | 'login' | 'bootstrap'

function copyText(text: string, label: string): void {
  void navigator.clipboard
    ?.writeText(text)
    .then(() => toast.success(`${label} copied`))
    .catch(() => toast.info(text))
}

export function HarpiaHubModal(): React.JSX.Element | null {
  const modalOpen = useHarpiaHubStore((s) => s.modalOpen)
  const modalTab = useHarpiaHubStore((s) => s.modalTab)
  const closeModal = useHarpiaHubStore((s) => s.closeModal)
  const setModalTab = useHarpiaHubStore((s) => s.setModalTab)

  const connection = useHarpiaHubStore((s) => s.connection)
  const connectionState = useHarpiaHubStore((s) => s.connectionState)
  const connectionError = useHarpiaHubStore((s) => s.connectionError)
  const serverInfo = useHarpiaHubStore((s) => s.serverInfo)
  const onlineUserIds = useHarpiaHubStore((s) => s.onlineUserIds)
  const users = useHarpiaHubStore((s) => s.users)
  const invites = useHarpiaHubStore((s) => s.invites)
  const hostStatus = useHarpiaHubStore((s) => s.hostStatus)
  const tunnels = useHarpiaHubStore((s) => s.tunnels)

  const connectWithLogin = useHarpiaHubStore((s) => s.connectWithLogin)
  const connectWithInvite = useHarpiaHubStore((s) => s.connectWithInvite)
  const bootstrapAndConnect = useHarpiaHubStore((s) => s.bootstrapAndConnect)
  const disconnect = useHarpiaHubStore((s) => s.disconnect)
  const refreshHostStatus = useHarpiaHubStore((s) => s.refreshHostStatus)
  const startLocalHost = useHarpiaHubStore((s) => s.startLocalHost)
  const stopLocalHost = useHarpiaHubStore((s) => s.stopLocalHost)
  const updatePublicUrl = useHarpiaHubStore((s) => s.updatePublicUrl)
  const detectTunnels = useHarpiaHubStore((s) => s.detectTunnels)
  const refreshTeamAdmin = useHarpiaHubStore((s) => s.refreshTeamAdmin)
  const createInvite = useHarpiaHubStore((s) => s.createInvite)
  const revokeInvite = useHarpiaHubStore((s) => s.revokeInvite)
  const createUser = useHarpiaHubStore((s) => s.createUser)
  const updateUser = useHarpiaHubStore((s) => s.updateUser)
  const deleteUser = useHarpiaHubStore((s) => s.deleteUser)

  // Connect tab state
  const [connectMode, setConnectMode] = useState<ConnectSubMode>('invite')
  const [joinPaste, setJoinPaste] = useState('')
  const [serverUrl, setServerUrl] = useState('')
  const [inviteToken, setInviteToken] = useState('')
  const [pinnedFingerprint, setPinnedFingerprint] = useState('')
  const [probedInfo, setProbedInfo] = useState<HubServerInfo | null>(null)
  const [identifier, setIdentifier] = useState('')
  const [name, setName] = useState('')
  const [handle, setHandle] = useState('')
  const [hubNameClaim, setHubNameClaim] = useState('Harpia Hub')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  // Host tab state
  const [hostHubName, setHostHubName] = useState('My Harpia Hub')
  const [hostPort, setHostPort] = useState('4270')
  const [hostOwnerName, setHostOwnerName] = useState('Owner')
  const [hostOwnerHandle, setHostOwnerHandle] = useState('owner')
  const [hostOwnerPassword, setHostOwnerPassword] = useState('')
  const [customPublicUrl, setCustomPublicUrl] = useState('')

  // Team & Access tab state
  const [inviteLabel, setInviteLabel] = useState('')
  const [inviteRole, setInviteRole] = useState<HubUserRole>('member')
  const [inviteMaxUses, setInviteMaxUses] = useState('1')
  const [inviteHours, setInviteHours] = useState('72')
  const [showDirectUserForm, setShowDirectUserForm] = useState(false)
  const [directName, setDirectName] = useState('')
  const [directHandle, setDirectHandle] = useState('')
  const [directPassword, setDirectPassword] = useState('')
  const [directRole, setDirectRole] = useState<HubUserRole>('member')

  useEffect(() => {
    if (!modalOpen) return
    void refreshHostStatus()
    if (connection) {
      void refreshTeamAdmin()
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeModal()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [modalOpen, closeModal, refreshHostStatus, refreshTeamAdmin, connection])

  useEffect(() => {
    if (modalOpen && modalTab === 'host') {
      void detectTunnels()
    }
  }, [modalOpen, modalTab, detectTunnels])

  useEffect(() => {
    const activePublic = hostStatus?.publicUrl ?? serverInfo?.publicUrl ?? ''
    setCustomPublicUrl(activePublic)
  }, [hostStatus?.publicUrl, serverInfo?.publicUrl])

  if (!modalOpen) return null

  const isAdmin = connection?.userRole === 'owner' || connection?.userRole === 'admin'
  const activePort = hostStatus?.bindAddr?.split(':').pop() || hostPort || '4270'

  const handleJoinPasteChange = (value: string): void => {
    setJoinPaste(value)
    const parsed = parseHubJoinInput(value)
    if (parsed.serverUrl) setServerUrl(parsed.serverUrl)
    if (parsed.inviteToken) setInviteToken(parsed.inviteToken)
    if (parsed.serverFingerprint) setPinnedFingerprint(parsed.serverFingerprint)
  }

  const handleProbeServer = async (): Promise<void> => {
    const normalized = normalizeHubUrl(serverUrl)
    if (!normalized) {
      toast.error('Enter a Harpia Hub Server URL first')
      return
    }
    setBusy(true)
    try {
      const info = await fetchHubServerInfo(normalized)
      setProbedInfo(info)
      if (info.needsSetup) {
        setConnectMode('bootstrap')
        setHubNameClaim(info.name)
        toast.info(`"${info.name}" is ready for first-time Owner setup`)
      } else {
        toast.success(`Reached "${info.name}" (${info.onlineCount} online)`)
      }
    } catch (err) {
      setProbedInfo(null)
      toast.error(err instanceof Error ? err.message : 'Could not reach Harpia Hub Server')
    } finally {
      setBusy(false)
    }
  }

  const handleConnectSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setFormError(null)
    setBusy(true)
    try {
      if (connectMode === 'invite') {
        if (!serverUrl.trim() || !inviteToken.trim()) {
          const msg =
            'Paste a valid Invite Link / Join Code or enter both Server URL and Invite Token'
          setFormError(msg)
          toast.error(msg)
          return
        }
        if (!name.trim()) {
          const msg = 'Enter your name (e.g. Kermit) to join the team'
          setFormError(msg)
          toast.error(msg)
          return
        }
        if (password.length > 0 && password.length < 6) {
          const msg = 'Optional password must be at least 6 characters (or leave blank)'
          setFormError(msg)
          toast.error(msg)
          return
        }
        const profile = await connectWithInvite(
          serverUrl,
          inviteToken,
          name,
          handle || null,
          password,
          pinnedFingerprint || null
        )
        toast.success(`Joined ${profile.hubName} as @${profile.userHandle}`)
        setPassword('')
        setFormError(null)
        setModalTab('team')
      } else if (connectMode === 'login') {
        if (!serverUrl.trim() || !identifier.trim() || !password) {
          const msg = 'Server URL, handle/email, and password are required'
          setFormError(msg)
          toast.error(msg)
          return
        }
        const profile = await connectWithLogin(serverUrl, identifier, password)
        toast.success(`Connected to ${profile.hubName} as @${profile.userHandle}`)
        setPassword('')
        setFormError(null)
        closeModal()
      } else {
        if (!serverUrl.trim() || !name.trim() || password.length < 6) {
          const msg = 'Server URL, owner name, and password (6+ chars) are required'
          setFormError(msg)
          toast.error(msg)
          return
        }
        const profile = await bootstrapAndConnect(
          serverUrl,
          hubNameClaim,
          name,
          handle || name,
          password
        )
        toast.success(`Claimed Owner of ${profile.hubName}`)
        setPassword('')
        setFormError(null)
        setModalTab('team')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection failed'
      setFormError(msg)
      toast.error(msg)
    } finally {
      setBusy(false)
    }
  }

  const handleStartLocalHost = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    try {
      const portNum = Number.parseInt(hostPort, 10)
      const st = await startLocalHost({
        hubName: hostHubName.trim() || 'Harpia Hub',
        bindHost: '0.0.0.0',
        port: Number.isFinite(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 4270,
        publicUrl: customPublicUrl.trim() || null,
        ownerName: hostOwnerName.trim() || 'Owner',
        ownerHandle: hostOwnerHandle.trim() || 'owner',
        ownerPassword: hostOwnerPassword.trim() || null
      })
      if (st?.running) {
        toast.success(`Harpia Hub Server "${st.hubName}" is live on ${st.localUrl}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start Harpia Hub Server')
    } finally {
      setBusy(false)
    }
  }

  const handleSavePublicUrl = async (urlOverride?: string): Promise<void> => {
    const target = (urlOverride ?? customPublicUrl).trim()
    setBusy(true)
    try {
      await updatePublicUrl(target || null)
      if (urlOverride !== undefined) setCustomPublicUrl(urlOverride)
      toast.success(target ? `Public URL set to ${target}` : 'Public URL cleared')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Invalid Public URL')
    } finally {
      setBusy(false)
    }
  }

  const handleCreateInvite = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    try {
      const inv = await createInvite({
        label: inviteLabel.trim() || null,
        role: inviteRole,
        maxUses: Number.parseInt(inviteMaxUses, 10) || 1,
        expiresInHours: Number.parseInt(inviteHours, 10) || 72
      })
      if (inv) {
        setInviteLabel('')
        copyText(inv.joinUrl ?? inv.joinCode, inv.joinUrl ? 'Invite Link' : 'Join Code')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create invite')
    } finally {
      setBusy(false)
    }
  }

  const handleDirectCreateUser = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    try {
      const created = await createUser({
        name: directName.trim(),
        handle: directHandle.trim() || null,
        email: null,
        role: directRole,
        password: directPassword
      })
      if (created) {
        setDirectName('')
        setDirectHandle('')
        setDirectPassword('')
        setShowDirectUserForm(false)
        toast.success(`Created @${created.handle}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create user')
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Harpia Hub Server"
      onClick={closeModal}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-[#12151C] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border bg-[#161922] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-lg bg-[#D9531E]/18 text-[#F97316]">
              <Server className="size-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-foreground">Harpia Hub</h2>
              <p className="text-[11px] text-muted-foreground">
                Real-time WebSocket sync for Harpia Collab across Desktop, Web &amp; Mobile
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {connection ? (
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium',
                  connectionState === 'connected'
                    ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                    : 'border-amber-500/35 bg-amber-500/12 text-amber-200'
                )}
              >
                <Wifi className="size-3" />
                {connection.hubName}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background/60 px-2.5 py-0.5 text-[11px] text-muted-foreground">
                <WifiOff className="size-3" />
                Local only
              </span>
            )}
            <button
              type="button"
              onClick={closeModal}
              aria-label="Close Harpia Hub"
              className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="flex items-center gap-1 border-b border-border bg-[#141720] px-5 py-2">
          {(
            [
              { id: 'connect', label: 'Connect / Join', icon: KeyRound },
              { id: 'host', label: 'Host Hub Server', icon: Server },
              { id: 'team', label: `Team & Access${users.length ? ` (${users.length})` : ''}`, icon: Users }
            ] as const
          ).map((tab) => {
            const Icon = tab.icon
            const active = modalTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setModalTab(tab.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                  active
                    ? 'bg-[#D9531E]/18 text-[#FDBA74] ring-1 ring-[#D9531E]/40'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                )}
              >
                <Icon className="size-3.5" />
                <span>{tab.label}</span>
              </button>
            )
          })}
        </div>

        {/* Content */}
        <div className="min-h-0 flex-1 overflow-y-auto p-5 text-xs scrollbar-sleek">
          {/* TAB 1: CONNECT / JOIN */}
          {modalTab === 'connect' ? (
            <div className="space-y-4">
              {connection ? (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-foreground">{connection.hubName}</p>
                      <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                        {serverInfo?.publicUrl ?? connection.serverUrl}
                      </p>
                      <p className="mt-1.5 text-xs text-emerald-200">
                        Signed in as <strong>{connection.userName}</strong> (@{connection.userHandle}) ·{' '}
                        <span className="capitalize">{connection.userRole}</span> ·{' '}
                        {onlineUserIds.length || 1} online
                      </p>
                      {connectionError ? (
                        <p className="mt-1 text-[11px] text-amber-300">{connectionError}</p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void disconnect().then(() => toast.info('Disconnected from Harpia Hub'))
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:border-destructive hover:text-destructive"
                    >
                      <LogOut className="size-3.5" />
                      Disconnect
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'invite', label: '1-Click Join with Invite' },
                    { id: 'login', label: 'Sign In (URL + Password)' },
                    { id: 'bootstrap', label: 'Claim Fresh Hub Server' }
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setConnectMode(m.id)}
                    className={cn(
                      'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                      connectMode === m.id
                        ? 'border-[#D9531E] bg-[#D9531E]/15 text-foreground'
                        : 'border-border text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <form noValidate onSubmit={(e) => void handleConnectSubmit(e)} className="space-y-3 rounded-xl border border-border bg-[#161922] p-4">
                {connectMode === 'invite' ? (
                  <>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Paste Invite Link or Join Code from your teammate
                      </span>
                      <input
                        type="text"
                        value={joinPaste}
                        onChange={(e) => handleJoinPasteChange(e.target.value)}
                        placeholder="https://.../hub/join/hi_... or harpia-hub://join?url=..."
                        className="w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-foreground focus:border-[#D9531E] focus:outline-none"
                      />
                    </label>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="block space-y-1">
                        <span className="text-[11px] text-muted-foreground">Hub Server URL</span>
                        <input
                          type="text"
                          required
                          value={serverUrl}
                          onChange={(e) => setServerUrl(e.target.value)}
                          placeholder="https://hub.example.com"
                          className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-[11px] text-muted-foreground">Invite Token</span>
                        <input
                          type="text"
                          required
                          value={inviteToken}
                          onChange={(e) => setInviteToken(e.target.value)}
                          placeholder="hi_..."
                          className="w-full rounded-md border border-border bg-background px-3 py-1.5 font-mono text-xs focus:border-[#D9531E] focus:outline-none"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <label className="block space-y-1">
                        <span className="text-[11px] text-muted-foreground">Your Name</span>
                        <input
                          type="text"
                          required
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder="Kermit"
                          className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-[11px] text-muted-foreground">Handle (optional)</span>
                        <input
                          type="text"
                          value={handle}
                          onChange={(e) => setHandle(e.target.value)}
                          placeholder="kermit"
                          className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-[11px] text-muted-foreground">Password (optional)</span>
                        <input
                          type="password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="Optional"
                          className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                        />
                      </label>
                    </div>
                    {formError ? (
                      <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                        {formError}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <div className="flex items-end gap-2">
                      <label className="min-w-0 flex-1 space-y-1">
                        <span className="text-[11px] text-muted-foreground">Harpia Hub Server URL</span>
                        <input
                          type="text"
                          required
                          value={serverUrl}
                          onChange={(e) => setServerUrl(e.target.value)}
                          placeholder="https://hub.mycompany.com or http://100.x.y.z:4270"
                          className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleProbeServer()}
                        className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:border-[#D9531E]"
                      >
                        Check Server
                      </button>
                    </div>
                    {probedInfo ? (
                      <p className="text-[11px] text-emerald-300">
                        Server reachable: <strong>{probedInfo.name}</strong> (v{probedInfo.version})
                      </p>
                    ) : null}

                    {connectMode === 'login' ? (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="block space-y-1">
                          <span className="text-[11px] text-muted-foreground">Handle or Email</span>
                          <input
                            type="text"
                            required
                            value={identifier}
                            onChange={(e) => setIdentifier(e.target.value)}
                            placeholder="kermit"
                            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="text-[11px] text-muted-foreground">Password</span>
                          <input
                            type="password"
                            required
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                          />
                        </label>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="block space-y-1">
                          <span className="text-[11px] text-muted-foreground">Hub Name</span>
                          <input
                            type="text"
                            required
                            value={hubNameClaim}
                            onChange={(e) => setHubNameClaim(e.target.value)}
                            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="text-[11px] text-muted-foreground">Owner Name</span>
                          <input
                            type="text"
                            required
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            placeholder="Joao"
                            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="text-[11px] text-muted-foreground">Owner Handle</span>
                          <input
                            type="text"
                            required
                            value={handle}
                            onChange={(e) => setHandle(e.target.value)}
                            placeholder="joao"
                            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="text-[11px] text-muted-foreground">Owner Password</span>
                          <input
                            type="password"
                            required
                            minLength={6}
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                          />
                        </label>
                      </div>
                    )}
                  </>
                )}

                <div className="flex justify-end pt-1">
                  <button
                    type="submit"
                    disabled={busy}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#D9531E] px-4 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-95 disabled:opacity-45"
                  >
                    <Check className="size-3.5" />
                    {busy
                      ? 'Connecting...'
                      : connectMode === 'invite'
                        ? 'Join Harpia Hub'
                        : connectMode === 'login'
                          ? 'Sign In & Connect'
                          : 'Initialize Hub & Connect'}
                  </button>
                </div>
              </form>
            </div>
          ) : null}

          {/* TAB 2: HOST ON THIS PC */}
          {modalTab === 'host' ? (
            <div className="space-y-4">
              {hostStatus?.running ? (
                <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/[0.06] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="size-2.5 rounded-full bg-emerald-400" />
                        <h3 className="text-sm font-semibold text-foreground">
                          {hostStatus.hubName} is running on this computer
                        </h3>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                        Local: {hostStatus.localUrl} · Bind: {hostStatus.bindAddr}
                      </p>
                      {hostStatus.publicUrl ? (
                        <p className="mt-0.5 font-mono text-[11px] text-emerald-300">
                          Public URL: {hostStatus.publicUrl}
                        </p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => void stopLocalHost().then(() => toast.info('Local Hub stopped'))}
                      className="inline-flex items-center gap-1.5 rounded-md border border-destructive/50 bg-destructive/15 px-3 py-1.5 text-xs font-semibold text-red-200 hover:bg-destructive/25"
                    >
                      <Square className="size-3" />
                      Stop Server
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  onSubmit={(e) => void handleStartLocalHost(e)}
                  className="space-y-3 rounded-xl border border-border bg-[#161922] p-4"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">
                      Host Harpia Hub Server directly inside Harpia Desktop
                    </h3>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      Starts an embedded lightweight Rust WebSocket server on this PC and signs you in as Owner automatically.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="block space-y-1 sm:col-span-2">
                      <span className="text-[11px] text-muted-foreground">Hub Name</span>
                      <input
                        type="text"
                        value={hostHubName}
                        onChange={(e) => setHostHubName(e.target.value)}
                        placeholder="BidChex Hub"
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-muted-foreground">Port</span>
                      <input
                        type="number"
                        value={hostPort}
                        onChange={(e) => setHostPort(e.target.value)}
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 font-mono text-xs focus:border-[#D9531E] focus:outline-none"
                      />
                    </label>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="block space-y-1">
                      <span className="text-[11px] text-muted-foreground">Your Name</span>
                      <input
                        type="text"
                        value={hostOwnerName}
                        onChange={(e) => setHostOwnerName(e.target.value)}
                        placeholder="Joao"
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-muted-foreground">Your Handle</span>
                      <input
                        type="text"
                        value={hostOwnerHandle}
                        onChange={(e) => setHostOwnerHandle(e.target.value)}
                        placeholder="joao"
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-muted-foreground">Owner Password (optional)</span>
                      <input
                        type="password"
                        value={hostOwnerPassword}
                        onChange={(e) => setHostOwnerPassword(e.target.value)}
                        placeholder="For login from other devices"
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                      />
                    </label>
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={busy}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#D9531E] px-4 py-2 text-xs font-semibold text-white hover:opacity-95 disabled:opacity-45"
                    >
                      <Play className="size-3.5" />
                      {busy ? 'Starting...' : 'Start Local Hub Server'}
                    </button>
                  </div>
                </form>
              )}

              {/* Exposure / Tunnels (Tailscale, ngrok, Custom URL) */}
              <div className="space-y-3 rounded-xl border border-border bg-[#161922] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Globe className="size-4 text-[#F97316]" />
                    <h3 className="text-xs font-semibold text-foreground">
                      Expose to Your Team (Tailscale, ngrok, or Custom Domain)
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => void detectTunnels(Number.parseInt(activePort, 10) || 4270)}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    <RefreshCw className="size-3" />
                    Scan Tunnels
                  </button>
                </div>

                <div className="flex gap-2">
                  <input
                    type="url"
                    value={customPublicUrl}
                    onChange={(e) => setCustomPublicUrl(e.target.value)}
                    placeholder="https://your-tunnel.ngrok-free.app or https://hub.yourdomain.com"
                    className="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-1.5 font-mono text-xs focus:border-[#D9531E] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy || (!hostStatus?.running && !isAdmin)}
                    onClick={() => void handleSavePublicUrl()}
                    className="rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
                  >
                    Save URL
                  </button>
                </div>

                {tunnels && tunnels.candidates.length > 0 ? (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-muted-foreground">
                      Detected on this machine:
                    </p>
                    {tunnels.candidates.map((cand) => (
                      <div
                        key={`${cand.provider}-${cand.url}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-background/70 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                'size-2 rounded-full',
                                cand.active ? 'bg-emerald-400' : 'bg-muted-foreground/50'
                              )}
                            />
                            <span className="font-medium text-foreground">{cand.label}</span>
                          </div>
                          <p className="truncate font-mono text-[11px] text-[#FDBA74]">{cand.url}</p>
                          <p className="text-[10px] text-muted-foreground">{cand.hint}</p>
                        </div>
                        <button
                          type="button"
                          disabled={!hostStatus?.running && !isAdmin}
                          onClick={() => void handleSavePublicUrl(cand.url)}
                          className="rounded-md border border-[#D9531E]/50 bg-[#D9531E]/15 px-2.5 py-1 text-[11px] font-medium text-[#FDBA74] hover:bg-[#D9531E]/25 disabled:opacity-40"
                        >
                          Use this URL
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-border/70 bg-background/60 p-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-foreground">Tailscale Funnel</span>
                      <button
                        type="button"
                        onClick={() => copyText(`tailscale funnel ${activePort}`, 'Tailscale command')}
                        className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                      >
                        <Copy className="size-3" />
                        Copy
                      </button>
                    </div>
                    <code className="mt-1 block font-mono text-[11px] text-muted-foreground">
                      tailscale funnel {activePort}
                    </code>
                  </div>
                  <div className="rounded-lg border border-border/70 bg-background/60 p-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-foreground">ngrok HTTPS Tunnel</span>
                      <button
                        type="button"
                        onClick={() => copyText(`ngrok http ${activePort}`, 'ngrok command')}
                        className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                      >
                        <Copy className="size-3" />
                        Copy
                      </button>
                    </div>
                    <code className="mt-1 block font-mono text-[11px] text-muted-foreground">
                      ngrok http {activePort}
                    </code>
                  </div>
                </div>

                <div className="rounded-lg border border-border/70 bg-background/60 p-2.5">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                      <Terminal className="size-3.5 text-[#F97316]" />
                      Standalone Server (Linux / macOS / Windows VPS)
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        copyText(
                          `harpia hub serve --host 0.0.0.0 --port ${activePort} --name "${hostHubName}"`,
                          'Server command'
                        )
                      }
                      className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      <Copy className="size-3" />
                      Copy
                    </button>
                  </div>
                  <code className="mt-1 block break-all font-mono text-[11px] text-muted-foreground">
                    harpia hub serve --host 0.0.0.0 --port {activePort} --name &quot;{hostHubName}&quot;
                  </code>
                </div>
              </div>
            </div>
          ) : null}

          {/* TAB 3: TEAM & ACCESS */}
          {modalTab === 'team' ? (
            !connection ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border p-10 text-center">
                <Users className="size-7 text-muted-foreground/60" />
                <p className="mt-2 text-sm font-semibold text-foreground">
                  Connect to or host a Harpia Hub Server first
                </p>
                <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                  Start a local Harpia Hub Server on this PC or connect to an existing one to generate invite links and manage teammates.
                </p>
                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    onClick={() => setModalTab('host')}
                    className="rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white"
                  >
                    Host on this PC
                  </button>
                  <button
                    type="button"
                    onClick={() => setModalTab('connect')}
                    className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground"
                  >
                    Connect to Server
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {isAdmin ? (
                  <form
                    onSubmit={(e) => void handleCreateInvite(e)}
                    className="space-y-3 rounded-xl border border-[#D9531E]/35 bg-[#D9531E]/[0.05] p-4"
                  >
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#FDBA74]">
                        <Link2 className="size-3.5" />
                        Invite Teammates (1-Click Join Link &amp; Code)
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowDirectUserForm((v) => !v)}
                        className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        <UserPlus className="size-3" />
                        {showDirectUserForm ? 'Hide manual create' : 'Create with password'}
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <input
                        type="text"
                        value={inviteLabel}
                        onChange={(e) => setInviteLabel(e.target.value)}
                        placeholder="Label (e.g. Kermit)"
                        className="col-span-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                      />
                      <select
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value as HubUserRole)}
                        className="rounded-md border border-border bg-background px-2 py-1.5 text-xs"
                      >
                        <option value="member">Member</option>
                        <option value="admin">Admin</option>
                      </select>
                      <button
                        type="submit"
                        disabled={busy}
                        className="inline-flex items-center justify-center gap-1 rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white"
                      >
                        <Plus className="size-3.5" />
                        Generate
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                      <label className="flex items-center gap-1.5">
                        <span>Max uses</span>
                        <select
                          value={inviteMaxUses}
                          onChange={(e) => setInviteMaxUses(e.target.value)}
                          className="rounded border border-border bg-background px-1.5 py-0.5 text-foreground"
                        >
                          <option value="1">1 person</option>
                          <option value="5">5 people</option>
                          <option value="25">25 people</option>
                        </select>
                      </label>
                      <label className="flex items-center gap-1.5">
                        <span>Expires</span>
                        <select
                          value={inviteHours}
                          onChange={(e) => setInviteHours(e.target.value)}
                          className="rounded border border-border bg-background px-1.5 py-0.5 text-foreground"
                        >
                          <option value="24">24 hours</option>
                          <option value="72">3 days</option>
                          <option value="168">7 days</option>
                        </select>
                      </label>
                    </div>
                  </form>
                ) : null}

                {isAdmin && showDirectUserForm ? (
                  <form
                    onSubmit={(e) => void handleDirectCreateUser(e)}
                    className="space-y-2.5 rounded-xl border border-border bg-[#161922] p-4"
                  >
                    <p className="font-semibold text-foreground">Create User Directly</p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        required
                        value={directName}
                        onChange={(e) => setDirectName(e.target.value)}
                        placeholder="Full name (e.g. Kermit)"
                        className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        value={directHandle}
                        onChange={(e) => setDirectHandle(e.target.value)}
                        placeholder="Handle (e.g. kermit)"
                        className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="password"
                        required
                        minLength={6}
                        value={directPassword}
                        onChange={(e) => setDirectPassword(e.target.value)}
                        placeholder="Initial password (min 6 chars)"
                        className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                      />
                      <div className="flex gap-2">
                        <select
                          value={directRole}
                          onChange={(e) => setDirectRole(e.target.value as HubUserRole)}
                          className="flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs"
                        >
                          <option value="member">Member</option>
                          <option value="admin">Admin</option>
                        </select>
                        <button
                          type="submit"
                          disabled={busy}
                          className="rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white"
                        >
                          Create
                        </button>
                      </div>
                    </div>
                  </form>
                ) : null}

                {/* Active Invites List */}
                {isAdmin && invites.filter((i) => !i.revoked).length > 0 ? (
                  <div className="space-y-2">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      Active Invites
                    </h3>
                    {invites
                      .filter((i) => !i.revoked)
                      .slice(0, 6)
                      .map((inv) => (
                        <div
                          key={inv.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-[#161922] px-3 py-2"
                        >
                          <div className="min-w-0">
                            <p className="font-medium text-foreground">
                              {inv.label || 'Team invite'} ·{' '}
                              <span className="capitalize text-muted-foreground">{inv.role}</span> ·{' '}
                              <span className="text-[11px] text-muted-foreground">
                                {inv.usesCount}/{inv.maxUses} used
                              </span>
                            </p>
                            <p className="truncate font-mono text-[10px] text-muted-foreground max-w-[340px]">
                              {inv.joinUrl ?? inv.joinCode}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {inv.joinUrl ? (
                              <button
                                type="button"
                                onClick={() => copyText(inv.joinUrl ?? '', 'Invite Link')}
                                className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-[11px] hover:border-[#D9531E]"
                              >
                                <Copy className="size-3" />
                                Link
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => copyText(inv.joinCode, 'Join Code')}
                              className="inline-flex items-center gap-1 rounded border border-[#D9531E]/50 bg-[#D9531E]/15 px-2 py-1 text-[11px] font-medium text-[#FDBA74]"
                            >
                              <Copy className="size-3" />
                              Code
                            </button>
                            <button
                              type="button"
                              aria-label="Revoke invite"
                              onClick={() => void revokeInvite(inv.id)}
                              className="rounded p-1 text-muted-foreground hover:text-destructive"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                  </div>
                ) : null}

                {/* Hub Users Roster */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      Hub Members ({users.length})
                    </h3>
                    <button
                      type="button"
                      onClick={() => void refreshTeamAdmin()}
                      className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      <RefreshCw className="size-3" />
                      Refresh
                    </button>
                  </div>
                  <div className="space-y-1.5">
                    {users.map((u) => {
                      const online = u.online || onlineUserIds.includes(u.id)
                      const isSelf = u.id === connection.userId
                      return (
                        <div
                          key={u.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-[#161922] px-3 py-2"
                        >
                          <div className="flex items-center gap-2.5">
                            <div className="relative">
                              <span
                                style={{ backgroundColor: u.avatarColor }}
                                className="flex size-7 items-center justify-center rounded-full text-xs font-semibold text-white"
                              >
                                {u.name.slice(0, 2).toUpperCase()}
                              </span>
                              <span
                                className={cn(
                                  'absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#161922]',
                                  online ? 'bg-emerald-400' : 'bg-zinc-600'
                                )}
                                title={online ? 'Online' : 'Offline'}
                              />
                            </div>
                            <div>
                              <p className="font-medium text-foreground">
                                {u.name}
                                {isSelf ? (
                                  <span className="ml-1 text-[10px] text-muted-foreground">(You)</span>
                                ) : null}
                                {!u.active ? (
                                  <span className="ml-1.5 rounded bg-destructive/20 px-1.5 py-0.5 text-[10px] text-red-300">
                                    Disabled
                                  </span>
                                ) : null}
                              </p>
                              <p className="text-[11px] text-muted-foreground">
                                @{u.handle} · <span className="capitalize">{u.role}</span>
                                {online ? ' · Online' : ''}
                              </p>
                            </div>
                          </div>

                          {isAdmin && u.role !== 'owner' ? (
                            <div className="flex items-center gap-1.5">
                              <select
                                value={u.role}
                                onChange={(e) =>
                                  void updateUser({
                                    id: u.id,
                                    name: null,
                                    email: null,
                                    role: e.target.value as HubUserRole,
                                    active: null,
                                    newPassword: null
                                  })
                                }
                                className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px]"
                              >
                                <option value="member">Member</option>
                                <option value="admin">Admin</option>
                              </select>
                              <button
                                type="button"
                                onClick={() =>
                                  void updateUser({
                                    id: u.id,
                                    name: null,
                                    email: null,
                                    role: null,
                                    active: !u.active,
                                    newPassword: null
                                  })
                                }
                                title={u.active ? 'Disable account' : 'Re-enable account'}
                                className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                              >
                                <Shield className="size-3" />
                                {u.active ? 'Disable' : 'Enable'}
                              </button>
                              <button
                                type="button"
                                aria-label={`Remove ${u.name}`}
                                onClick={() => void deleteUser(u.id)}
                                className="rounded p-1 text-muted-foreground hover:text-destructive"
                              >
                                <Trash2 className="size-3.5" />
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  )
}
