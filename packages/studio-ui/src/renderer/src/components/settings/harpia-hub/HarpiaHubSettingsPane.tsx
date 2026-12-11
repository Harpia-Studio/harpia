import { useEffect, useState } from 'react'
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Link2,
  Lock,
  LogOut,
  MessageSquare,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  Wifi
} from 'lucide-react'
import { toast } from 'sonner'
import type { HubServerInfo, HubUserRole } from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import {
  fetchHubServerInfo,
  normalizeHubUrl,
  parseHubJoinInput
} from '@/store/hub/harpia-hub-client'
import { useHarpiaHubStore } from '@/store/hub/harpia-hub-store'

type HubSettingsTab = 'host' | 'connect' | 'team' | 'download'
type ConnectMode = 'invite' | 'login' | 'bootstrap'

const RELEASES_URL = 'https://github.com/Harpia-Studio/harpia/releases'

function shortenFingerprint(fp: string | null | undefined): string {
  if (!fp) return 'Not available'
  if (fp.length <= 28) return fp
  return `${fp.slice(0, 18)}...${fp.slice(-10)}`
}

export function HarpiaHubSettingsPane(): React.JSX.Element {
  const connection = useHarpiaHubStore((s) => s.connection)
  const connectionState = useHarpiaHubStore((s) => s.connectionState)
  const connectionError = useHarpiaHubStore((s) => s.connectionError)
  const serverInfo = useHarpiaHubStore((s) => s.serverInfo)
  const pqStatus = useHarpiaHubStore((s) => s.pqStatus)
  const collabPrefs = useHarpiaHubStore((s) => s.collabPrefs)
  const onlineUserIds = useHarpiaHubStore((s) => s.onlineUserIds)
  const users = useHarpiaHubStore((s) => s.users)
  const invites = useHarpiaHubStore((s) => s.invites)
  const hostStatus = useHarpiaHubStore((s) => s.hostStatus)
  const tunnels = useHarpiaHubStore((s) => s.tunnels)

  const initialize = useHarpiaHubStore((s) => s.initialize)
  const updateCollabPrefs = useHarpiaHubStore((s) => s.updateCollabPrefs)
  const refreshPqStatus = useHarpiaHubStore((s) => s.refreshPqStatus)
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

  const [activeTab, setActiveTab] = useState<HubSettingsTab>(
    connection ? 'host' : 'connect'
  )
  const [connectMode, setConnectMode] = useState<ConnectMode>('invite')
  const [busy, setBusy] = useState(false)
  const [connectFormError, setConnectFormError] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Connect / Join form
  const [joinPaste, setJoinPaste] = useState('')
  const [serverUrl, setServerUrl] = useState(connection?.serverUrl ?? '')
  const [inviteToken, setInviteToken] = useState('')
  const [pinnedFingerprint, setPinnedFingerprint] = useState('')
  const [probedInfo, setProbedInfo] = useState<HubServerInfo | null>(null)
  const [identifier, setIdentifier] = useState('')
  const [fullName, setFullName] = useState('')
  const [handle, setHandle] = useState('')
  const [password, setPassword] = useState('')
  const [bootstrapHubName, setBootstrapHubName] = useState('Harpia Team Hub')

  // Host form
  const [hostHubName, setHostHubName] = useState(hostStatus?.hubName ?? 'My Harpia Hub')
  const [hostBindHost, setHostBindHost] = useState('0.0.0.0')
  const [hostPort, setHostPort] = useState('4270')
  const [hostOwnerName, setHostOwnerName] = useState('')
  const [hostOwnerHandle, setHostOwnerHandle] = useState('')
  const [hostOwnerPassword, setHostOwnerPassword] = useState('')
  const [publicUrlInput, setPublicUrlInput] = useState('')

  // Team & Invites form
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
    void initialize().then(() => {
      void refreshHostStatus()
      void refreshPqStatus()
      if (useHarpiaHubStore.getState().connection) {
        void refreshTeamAdmin()
      }
    })
  }, [initialize, refreshHostStatus, refreshPqStatus, refreshTeamAdmin])

  useEffect(() => {
    const activePublic = hostStatus?.publicUrl ?? serverInfo?.publicUrl ?? ''
    setPublicUrlInput(activePublic)
  }, [hostStatus?.publicUrl, serverInfo?.publicUrl])

  useEffect(() => {
    if (activeTab === 'host') {
      void detectTunnels()
    }
  }, [activeTab, detectTunnels])

  const isAdmin = connection?.userRole === 'owner' || connection?.userRole === 'admin'
  const activePort = hostStatus?.bindAddr?.split(':').pop() || hostPort || '4270'
  const effectiveServerFingerprint =
    pqStatus?.serverFingerprint ||
    serverInfo?.serverFingerprint ||
    hostStatus?.serverFingerprint ||
    connection?.serverFingerprint ||
    null

  const handleCopy = async (key: string, text: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      toast.success(`${label} copied`)
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev))
      }, 1800)
    } catch {
      toast.info(text)
    }
  }

  const handleOpenCollabSidebar = (): void => {
    const app = useAppStore.getState()
    if (!app.activeWorktreeId) {
      app.openHarpiaHubPage()
      return
    }
    app.setActiveView('terminal')
    if (!app.rightSidebarOpen) {
      app.toggleRightSidebar()
    }
    app.setRightSidebarTab('team-collab')
  }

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
      }
      toast.success(`Reachable: ${info.name}`, {
        description: info.serverFingerprint
          ? `PQ Fingerprint: ${shortenFingerprint(info.serverFingerprint)}`
          : undefined
      })
    } catch (err) {
      setProbedInfo(null)
      toast.error(err instanceof Error ? err.message : 'Could not reach Harpia Hub Server')
    } finally {
      setBusy(false)
    }
  }

  const handleConnectSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setConnectFormError(null)
    const normalized = normalizeHubUrl(serverUrl)
    if (!normalized) {
      const msg = 'Enter a Harpia Hub Server URL (or paste the invite link above)'
      setConnectFormError(msg)
      toast.error(msg)
      return
    }
    setBusy(true)
    try {
      if (connectMode === 'invite') {
        if (!inviteToken.trim() || !fullName.trim()) {
          const msg = 'Invite token and your display name are required'
          setConnectFormError(msg)
          toast.error(msg)
          return
        }
        if (password.length > 0 && password.length < 6) {
          const msg = 'Optional password must be at least 6 characters (or leave blank)'
          setConnectFormError(msg)
          toast.error(msg)
          return
        }
        await connectWithInvite(
          normalized,
          inviteToken.trim(),
          fullName.trim(),
          handle.trim() || null,
          password,
          pinnedFingerprint.trim() || null
        )
        toast.success('Joined Harpia Hub over Post-Quantum channel')
      } else if (connectMode === 'login') {
        if (!identifier.trim() || !password) {
          const msg = 'Enter your handle or email and password'
          setConnectFormError(msg)
          toast.error(msg)
          return
        }
        await connectWithLogin(
          normalized,
          identifier.trim(),
          password,
          pinnedFingerprint.trim() || null
        )
        toast.success('Connected to Harpia Hub over Post-Quantum channel')
      } else {
        if (!fullName.trim() || !handle.trim() || password.length < 6) {
          const msg = 'Owner name, handle, and password (6+ chars) are required'
          setConnectFormError(msg)
          toast.error(msg)
          return
        }
        await bootstrapAndConnect(
          normalized,
          bootstrapHubName.trim() || 'Harpia Hub',
          fullName.trim(),
          handle.trim(),
          password
        )
        toast.success('Initialized & connected to Harpia Hub (PQ protected)')
      }
      setPassword('')
      setConnectFormError(null)
      setActiveTab('team')
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection failed'
      setConnectFormError(msg)
      toast.error(msg)
    } finally {
      setBusy(false)
    }
  }

  const handleStartLocalHost = async (): Promise<void> => {
    const parsedPort = Number.parseInt(hostPort, 10)
    if (Number.isNaN(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      toast.error('Choose a valid port between 1024 and 65535')
      return
    }
    setBusy(true)
    try {
      const st = await startLocalHost({
        hubName: hostHubName.trim() || 'My Harpia Hub',
        bindHost: hostBindHost.trim() || '0.0.0.0',
        port: parsedPort,
        publicUrl: publicUrlInput.trim() || null,
        ownerName: hostOwnerName.trim() || 'Owner',
        ownerHandle: hostOwnerHandle.trim() || 'owner',
        ownerPassword: hostOwnerPassword.trim() || null
      })
      if (st?.running) {
        toast.success(`Harpia Hub Server running on ${st.bindAddr}`, {
          description: 'Post-Quantum channel (X25519 + ML-KEM-1024) active and Vault-sealed.'
        })
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start local Hub Server')
    } finally {
      setBusy(false)
    }
  }

  const handleStopLocalHost = async (): Promise<void> => {
    setBusy(true)
    try {
      await stopLocalHost()
      toast.info('Local Harpia Hub Server stopped')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not stop Hub Server')
    } finally {
      setBusy(false)
    }
  }

  const handleSavePublicUrl = async (urlOverride?: string): Promise<void> => {
    const target = (urlOverride ?? publicUrlInput).trim()
    setBusy(true)
    try {
      await updatePublicUrl(target || null)
      if (urlOverride !== undefined) setPublicUrlInput(urlOverride)
      toast.success(target ? `Public URL set to ${target}` : 'Public URL cleared')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Invalid public URL')
    } finally {
      setBusy(false)
    }
  }

  const handleCreateInvite = async (): Promise<void> => {
    setBusy(true)
    try {
      const created = await createInvite({
        label: inviteLabel.trim() || null,
        role: inviteRole,
        maxUses: Math.max(1, Number.parseInt(inviteMaxUses, 10) || 1),
        expiresInHours: Math.max(1, Number.parseInt(inviteHours, 10) || 72)
      })
      if (created) {
        setInviteLabel('')
        await handleCopy(
          `inv-${created.id}`,
          created.joinUrl ?? created.joinCode,
          'PQ-pinned invite link'
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create invite')
    } finally {
      setBusy(false)
    }
  }

  const handleCreateDirectUser = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!directName.trim() || directPassword.length < 6) {
      toast.error('Name and password (6+ chars) are required')
      return
    }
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
        toast.success(`User @${created.handle} created (Argon2id)`)
        setDirectName('')
        setDirectHandle('')
        setDirectPassword('')
        setShowDirectUserForm(false)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create user')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-6" data-testid="harpia-hub-settings-pane">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">Harpia Hub</h1>
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
              <ShieldCheck className="size-3" />
              Post-Quantum Ready
            </span>
          </div>
          <p className="text-sm text-muted-foreground">
            Team collaboration suite starting with Harpia Hub Collab, backed by your own lightweight
            Post-Quantum Harpia Hub Server.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleOpenCollabSidebar}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#D9531E]/50 bg-[#D9531E]/15 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-[#D9531E]/25"
          >
            <MessageSquare className="size-3.5 text-[#D9531E]" />
            Open Collab Sidebar
          </button>
          {connection ? (
            <button
              type="button"
              onClick={() => void disconnect()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <LogOut className="size-3.5" />
              Disconnect
            </button>
          ) : null}
        </div>
      </div>

      {/* Live Connection & Post-Quantum Security Posture Card */}
      <section className="rounded-xl border border-border bg-card/60 p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span
              className={cn(
                'size-2.5 rounded-full',
                connectionState === 'connected'
                  ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                  : connectionState === 'connecting' || connectionState === 'reconnecting'
                    ? 'bg-amber-400 animate-pulse'
                    : connectionState === 'error'
                      ? 'bg-red-500'
                      : 'bg-zinc-500'
              )}
            />
            <div>
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                <span>
                  {connection
                    ? `${connection.hubName} (${connection.isLocalHost ? 'Hosted on this PC' : 'Remote Hub'})`
                    : 'Not connected to a Harpia Hub Server'}
                </span>
                {connection ? (
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    @{connection.userHandle} ({connection.userRole})
                  </span>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {connection
                  ? `${connection.serverUrl} | ${onlineUserIds.length} online`
                  : 'Run Harpia Hub Server directly on this PC, connect to a teammate Hub, or self-host the standalone binary.'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {pqStatus?.pqChannelActive ? (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1 text-xs font-medium text-emerald-300">
                <Lock className="size-3.5" />
                PQ Channel Active
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground">
                <Lock className="size-3.5" />
                PQ Standby
              </span>
            )}
          </div>
        </div>

        {connectionError ? (
          <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            {connectionError}
          </div>
        ) : null}

        {/* Cryptographic Suite Chips */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Key Exchange (KEM)
            </p>
            <p className="mt-0.5 font-mono text-xs text-foreground">X25519 + ML-KEM-1024</p>
            <p className="text-[10px] text-muted-foreground">NIST FIPS 203 Category 5</p>
          </div>
          <div className="rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Hybrid Signatures
            </p>
            <p className="mt-0.5 font-mono text-xs text-foreground">Ed25519 + ML-DSA-87</p>
            <p className="text-[10px] text-muted-foreground">NIST FIPS 204 Strict AND</p>
          </div>
          <div className="rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Channel & KDF
            </p>
            <p className="mt-0.5 font-mono text-xs text-foreground">AES-256-GCM / SHA-384</p>
            <p className="text-[10px] text-muted-foreground">Tunnel-safe app encryption</p>
          </div>
          <div className="rounded-lg border border-border/70 bg-background/60 px-3 py-2">
            <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Auth & Local Storage
            </p>
            <p className="mt-0.5 font-mono text-xs text-foreground">Argon2id + Vault Sealed</p>
            <p className="text-[10px] text-muted-foreground">
              {connection?.sealedInVault ? 'Session token sealed in Vault' : '256-bit CSPRNG tokens'}
            </p>
          </div>
        </div>

        {/* Server & Device SHA-384 Fingerprints */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2">
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Hub Server SHA-384 Fingerprint
              </p>
              <p className="truncate font-mono text-[11px] text-foreground">
                {shortenFingerprint(effectiveServerFingerprint)}
              </p>
            </div>
            {effectiveServerFingerprint ? (
              <button
                type="button"
                onClick={() =>
                  void handleCopy('srv-fp', effectiveServerFingerprint, 'Server SHA-384 fingerprint')
                }
                className="shrink-0 rounded-md border border-border bg-card p-1.5 text-muted-foreground hover:text-foreground"
                title="Copy full SHA-384 server fingerprint"
              >
                {copiedKey === 'srv-fp' ? (
                  <Check className="size-3.5 text-emerald-400" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </button>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2">
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
                This Device PQ Identity (Vault Sealed)
              </p>
              <p className="truncate font-mono text-[11px] text-foreground">
                {shortenFingerprint(pqStatus?.deviceFingerprint)}
              </p>
            </div>
            {pqStatus?.deviceFingerprint ? (
              <button
                type="button"
                onClick={() =>
                  void handleCopy(
                    'dev-fp',
                    pqStatus.deviceFingerprint,
                    'Device PQ identity fingerprint'
                  )
                }
                className="shrink-0 rounded-md border border-border bg-card p-1.5 text-muted-foreground hover:text-foreground"
                title="Copy this device's SHA-384 PQ fingerprint"
              >
                {copiedKey === 'dev-fp' ? (
                  <Check className="size-3.5 text-emerald-400" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </button>
            ) : null}
          </div>
        </div>
      </section>

      {/* Feature Module: Harpia Hub Collab */}
      <section className="rounded-xl border border-border bg-card/50 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-lg bg-[#D9531E]/15 text-[#D9531E]">
              <Sparkles className="size-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">Harpia Hub Collab</h2>
                <span className="rounded-full bg-[#D9531E]/15 px-2 py-0.5 text-[10px] font-medium text-[#F97316]">
                  Hub Module
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                Shared topics, interactive /ui-explore HTML artifacts, teammate decision voting, and
                automatic AI session continuation.
              </p>
            </div>
          </div>
        </div>

        <div className="space-y-3">
          <label className="flex items-center justify-between gap-4 rounded-lg border border-border/60 bg-background/40 px-3.5 py-2.5 cursor-pointer">
            <div>
              <p className="text-xs font-medium text-foreground">Enable Harpia Hub Collab</p>
              <p className="text-[11px] text-muted-foreground">
                Show the Harpia Hub Collab panel in the right sidebar and "Send to Team Topic"
                actions in AI chat.
              </p>
            </div>
            <input
              type="checkbox"
              checked={collabPrefs.collabEnabled}
              onChange={(e) => updateCollabPrefs({ collabEnabled: e.target.checked })}
              className="size-4 accent-[#D9531E]"
            />
          </label>

          <label className="flex items-center justify-between gap-4 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.04] px-3.5 py-2.5 cursor-pointer">
            <div>
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="size-3.5 text-emerald-400" />
                <p className="text-xs font-medium text-foreground">
                  Require Post-Quantum signature before AI Auto-Resume
                </p>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Locally verify the teammate&apos;s Ed25519 + ML-DSA-87 decision signature before
                waking your local AI agent. Prevents remote prompt injection if a Hub server or
                tunnel is compromised.
              </p>
            </div>
            <input
              type="checkbox"
              checked={collabPrefs.requirePqSignedAutoResume}
              onChange={(e) =>
                updateCollabPrefs({ requirePqSignedAutoResume: e.target.checked })
              }
              className="size-4 accent-[#D9531E]"
            />
          </label>

          <label className="flex items-center justify-between gap-4 rounded-lg border border-border/60 bg-background/40 px-3.5 py-2.5 cursor-pointer">
            <div>
              <p className="text-xs font-medium text-foreground">
                Notify on teammate decisions & votes
              </p>
              <p className="text-[11px] text-muted-foreground">
                Show instant in-app notifications when a teammate picks a design direction or leaves
                feedback.
              </p>
            </div>
            <input
              type="checkbox"
              checked={collabPrefs.desktopNotifications}
              onChange={(e) => updateCollabPrefs({ desktopNotifications: e.target.checked })}
              className="size-4 accent-[#D9531E]"
            />
          </label>
        </div>
      </section>

      {/* Harpia Hub Server Management (Run Locally, Connect, Team & Access, Download) */}
      <section className="rounded-xl border border-border bg-card/50 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-card/80 px-4 py-3">
          <div className="flex items-center gap-2">
            <Server className="size-4 text-[#D9531E]" />
            <h2 className="text-sm font-semibold text-foreground">Harpia Hub Server</h2>
          </div>

          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-background/70 p-0.5">
            {(
              [
                { id: 'host', label: 'Run on this PC', icon: Radio },
                { id: 'connect', label: 'Connect / Join', icon: Wifi },
                {
                  id: 'team',
                  label: `Team & Access${users.length ? ` (${users.length})` : ''}`,
                  icon: Users
                },
                { id: 'download', label: 'Download Server', icon: Download }
              ] as const
            ).map((tab) => {
              const Icon = tab.icon
              const selected = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    selected
                      ? 'bg-[#D9531E] text-white'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{tab.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="p-4">
          {/* TAB 1: RUN LOCAL HUB SERVER */}
          {activeTab === 'host' ? (
            <div className="space-y-4">
              {hostStatus?.running ? (
                <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/8 p-3.5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="size-4 text-emerald-400" />
                      <div>
                        <p className="text-xs font-semibold text-foreground">
                          {hostStatus.hubName} is running on this PC
                        </p>
                        <p className="font-mono text-[11px] text-muted-foreground">
                          Bind: {hostStatus.bindAddr} | Local: {hostStatus.localUrl} | PQ Channels:{' '}
                          {hostStatus.pqActiveChannels}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleStopLocalHost()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50"
                    >
                      <Square className="size-3" />
                      Stop Server
                    </button>
                  </div>

                  {hostStatus.publicUrl ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs">
                      <span className="truncate font-mono text-emerald-300">
                        Public URL: {hostStatus.publicUrl}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy('pub-url', hostStatus.publicUrl!, 'Public Hub URL')
                        }
                        className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        Copy
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Start a lightweight, Post-Quantum encrypted Harpia Hub Server directly inside
                    Harpia. You can expose it to teammates with Tailscale, ngrok, or any custom
                    domain.
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Hub Name</span>
                      <input
                        type="text"
                        value={hostHubName}
                        onChange={(e) => setHostHubName(e.target.value)}
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Port</span>
                      <input
                        type="text"
                        value={hostPort}
                        onChange={(e) => setHostPort(e.target.value)}
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Bind Host</span>
                      <input
                        type="text"
                        value={hostBindHost}
                        onChange={(e) => setHostBindHost(e.target.value)}
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Your Name (Owner)</span>
                      <input
                        type="text"
                        value={hostOwnerName}
                        onChange={(e) => setHostOwnerName(e.target.value)}
                        placeholder="Your name"
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Owner Handle</span>
                      <input
                        type="text"
                        value={hostOwnerHandle}
                        onChange={(e) => setHostOwnerHandle(e.target.value)}
                        placeholder="owner"
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">Owner Password (optional)</span>
                      <input
                        type="password"
                        value={hostOwnerPassword}
                        onChange={(e) => setHostOwnerPassword(e.target.value)}
                        placeholder="Auto-generated if blank"
                        className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                      />
                    </label>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleStartLocalHost()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#D9531E] px-4 py-2 text-xs font-medium text-white hover:bg-[#c24717] disabled:opacity-50"
                  >
                    <Play className="size-3.5" />
                    {busy ? 'Starting Hub Server...' : 'Start Harpia Hub Server on this PC'}
                  </button>
                </div>
              )}

              {/* Tunnel & Public URL Helper */}
              <div className="rounded-lg border border-border/70 bg-background/50 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-foreground">
                      Expose over the Internet (Tailscale, ngrok, or Custom URL)
                    </h3>
                    <p className="text-[11px] text-muted-foreground">
                      Application-layer X25519 + ML-KEM-1024 encryption keeps your team&apos;s
                      traffic Post-Quantum safe even through ngrok TLS termination or classical
                      WireGuard tunnels.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void detectTunnels(Number.parseInt(activePort, 10) || 4270)}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                  >
                    <RefreshCw className="size-3" />
                    Scan Tailscale & ngrok
                  </button>
                </div>

                {tunnels?.candidates && tunnels.candidates.length > 0 ? (
                  <div className="space-y-1.5">
                    {tunnels.candidates.map((cand) => (
                      <div
                        key={`${cand.provider}-${cand.url}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-card/60 px-2.5 py-1.5 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-foreground">{cand.label}</span>
                            {cand.active ? (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                Active
                              </span>
                            ) : null}
                          </div>
                          <p className="truncate font-mono text-[11px] text-muted-foreground">
                            {cand.url}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSavePublicUrl(cand.url)}
                          className="rounded-md bg-[#D9531E]/15 px-2.5 py-1 text-[11px] font-medium text-[#F97316] hover:bg-[#D9531E]/25"
                        >
                          Use URL
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={publicUrlInput}
                    onChange={(e) => setPublicUrlInput(e.target.value)}
                    placeholder="https://hub.yourdomain.com or https://xxx.ngrok-free.app"
                    className="h-8 min-w-[220px] flex-1 rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                  />
                  <button
                    type="button"
                    disabled={busy || (!hostStatus?.running && !connection)}
                    onClick={() => void handleSavePublicUrl()}
                    className="rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                  >
                    Save Public URL
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-card/40 px-2.5 py-1.5">
                    <code className="truncate text-[11px] text-muted-foreground">
                      tailscale funnel {activePort}
                    </code>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy('cmd-ts', `tailscale funnel ${activePort}`, 'Tailscale command')
                      }
                      className="text-[11px] text-[#F97316] hover:underline"
                    >
                      Copy
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-card/40 px-2.5 py-1.5">
                    <code className="truncate text-[11px] text-muted-foreground">
                      ngrok http {activePort}
                    </code>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy('cmd-ng', `ngrok http ${activePort}`, 'ngrok command')
                      }
                      className="text-[11px] text-[#F97316] hover:underline"
                    >
                      Copy
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {/* TAB 2: CONNECT / JOIN */}
          {activeTab === 'connect' ? (
            <form onSubmit={(e) => void handleConnectSubmit(e)} className="space-y-4">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: 'invite', label: 'Join with Invite Link / Code' },
                    { id: 'login', label: 'Sign In (Password)' },
                    { id: 'bootstrap', label: 'Initialize New Server' }
                  ] as const
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() => setConnectMode(mode.id)}
                    className={cn(
                      'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                      connectMode === mode.id
                        ? 'border-[#D9531E]/60 bg-[#D9531E]/15 text-foreground'
                        : 'border-border bg-background/40 text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>

              {connectMode === 'invite' ? (
                <label className="block space-y-1 text-xs">
                  <span className="text-muted-foreground">
                    Paste Invite Link or Join Code (auto-pins server SHA-384 fingerprint)
                  </span>
                  <input
                    type="text"
                    value={joinPaste}
                    onChange={(e) => handleJoinPasteChange(e.target.value)}
                    placeholder="harpia-hub://join?url=...&token=hi_...&fp=sha384:..."
                    className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                  />
                </label>
              ) : null}

              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-[240px] flex-1 space-y-1 text-xs">
                  <span className="text-muted-foreground">Harpia Hub Server URL</span>
                  <input
                    type="text"
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder="http://127.0.0.1:4270 or https://hub.yourteam.com"
                    className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                  />
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleProbeServer()}
                  className="h-8 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted"
                >
                  Check Server
                </button>
              </div>

              {probedInfo ? (
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/8 px-3 py-2 text-xs">
                  <p className="font-medium text-emerald-200">
                    {probedInfo.name} (v{probedInfo.version}) | {probedInfo.onlineCount} online
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                    PQ Suite: {probedInfo.pqSuite || 'X25519 + ML-KEM-1024'}
                  </p>
                  {probedInfo.serverFingerprint ? (
                    <p className="font-mono text-[11px] text-emerald-300">
                      SHA-384 Fingerprint: {shortenFingerprint(probedInfo.serverFingerprint)}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {pinnedFingerprint ? (
                <div className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-[11px] text-emerald-200">
                  <ShieldCheck className="size-3.5 shrink-0" />
                  <span className="truncate font-mono">
                    Pinned Server Fingerprint: {shortenFingerprint(pinnedFingerprint)}
                  </span>
                </div>
              ) : null}

              {connectMode === 'invite' ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Invite Token</span>
                    <input
                      type="text"
                      value={inviteToken}
                      onChange={(e) => setInviteToken(e.target.value)}
                      placeholder="hi_..."
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Your Display Name</span>
                    <input
                      type="text"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Your name"
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Handle (optional)</span>
                    <input
                      type="text"
                      value={handle}
                      onChange={(e) => setHandle(e.target.value)}
                      placeholder="teammate"
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Password (optional)</span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Optional (only needed to sign in on another PC)"
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                    />
                  </label>
                </div>
              ) : null}

              {connectMode === 'login' ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Handle or Email</span>
                    <input
                      type="text"
                      value={identifier}
                      onChange={(e) => setIdentifier(e.target.value)}
                      placeholder="teammate"
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Password</span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                    />
                  </label>
                </div>
              ) : null}

              {connectMode === 'bootstrap' ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Hub Name</span>
                    <input
                      type="text"
                      value={bootstrapHubName}
                      onChange={(e) => setBootstrapHubName(e.target.value)}
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Owner Display Name</span>
                    <input
                      type="text"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Your name"
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Owner Handle</span>
                    <input
                      type="text"
                      value={handle}
                      onChange={(e) => setHandle(e.target.value)}
                      placeholder="owner"
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">Owner Password (Argon2id)</span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Minimum 6 characters"
                      className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                    />
                  </label>
                </div>
              ) : null}

              {connectFormError ? (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                  {connectFormError}
                </div>
              ) : null}

              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#D9531E] px-4 py-2 text-xs font-medium text-white hover:bg-[#c24717] disabled:opacity-50"
              >
                <KeyRound className="size-3.5" />
                {busy
                  ? 'Connecting with ML-KEM-1024...'
                  : connectMode === 'invite'
                    ? 'Join Hub (Post-Quantum Verified)'
                    : connectMode === 'login'
                      ? 'Sign In & Open PQ Channel'
                      : 'Initialize Hub & Sign In'}
              </button>
            </form>
          ) : null}

          {/* TAB 3: TEAM & ACCESS */}
          {activeTab === 'team' ? (
            !connection ? (
              <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                Start a local Harpia Hub Server or connect to an existing Hub first to manage team
                members and PQ-pinned invite links.
              </div>
            ) : (
              <div className="space-y-4">
                {isAdmin ? (
                  <div className="rounded-lg border border-border/70 bg-background/50 p-3.5 space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold text-foreground">
                        1-Click PQ-Pinned Invite Links
                      </h3>
                      <span className="text-[10px] text-emerald-300">
                        Embeds SHA-384 Server Fingerprint
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                      <input
                        type="text"
                        value={inviteLabel}
                        onChange={(e) => setInviteLabel(e.target.value)}
                        placeholder="Label (e.g. Teammate)"
                        className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                      />
                      <select
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value as HubUserRole)}
                        className="h-8 rounded-lg border border-border bg-background px-2 text-xs text-foreground"
                      >
                        <option value="member">Member</option>
                        <option value="admin">Admin</option>
                      </select>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={inviteMaxUses}
                        onChange={(e) => setInviteMaxUses(e.target.value)}
                        className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                        title="Max uses"
                      />
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCreateInvite()}
                        className="inline-flex h-8 items-center justify-center gap-1 rounded-lg bg-[#D9531E] px-3 text-xs font-medium text-white hover:bg-[#c24717] disabled:opacity-50"
                      >
                        <Link2 className="size-3.5" />
                        Generate Invite
                      </button>
                    </div>

                    {invites.length > 0 ? (
                      <div className="space-y-1.5 pt-1">
                        {invites.slice(0, 6).map((inv) => (
                          <div
                            key={inv.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-card/60 px-2.5 py-1.5 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <span className="font-medium text-foreground">
                                {inv.label || 'Team invite'}
                              </span>
                              <span className="ml-2 text-[11px] text-muted-foreground">
                                {inv.role} | {inv.usesCount}/{inv.maxUses} used
                                {inv.revoked ? ' | Revoked' : ''}
                              </span>
                              <p className="truncate font-mono text-[10px] text-muted-foreground">
                                {inv.joinCode}
                              </p>
                            </div>
                            <div className="flex items-center gap-1.5">
                              {!inv.revoked ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopy(
                                        `code-${inv.id}`,
                                        inv.joinCode,
                                        'PQ Join Code'
                                      )
                                    }
                                    className="rounded border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
                                  >
                                    Copy Code
                                  </button>
                                  {inv.joinUrl ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleCopy(
                                          `url-${inv.id}`,
                                          inv.joinUrl!,
                                          'Web Join Link'
                                        )
                                      }
                                      className="rounded border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
                                    >
                                      Copy Link
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    onClick={() => void revokeInvite(inv.id)}
                                    className="rounded border border-red-500/30 px-2 py-0.5 text-[11px] text-red-300 hover:bg-red-500/15"
                                  >
                                    Revoke
                                  </button>
                                </>
                              ) : null}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Roster & Direct User Create */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-foreground">
                      Hub Members ({users.length})
                    </h3>
                    {isAdmin ? (
                      <button
                        type="button"
                        onClick={() => setShowDirectUserForm((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                      >
                        <UserPlus className="size-3" />
                        Add User Directly
                      </button>
                    ) : null}
                  </div>

                  {showDirectUserForm && isAdmin ? (
                    <form
                      onSubmit={(e) => void handleCreateDirectUser(e)}
                      className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-background/60 p-3 sm:grid-cols-4"
                    >
                      <input
                        type="text"
                        value={directName}
                        onChange={(e) => setDirectName(e.target.value)}
                        placeholder="Display Name"
                        className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                      />
                      <input
                        type="text"
                        value={directHandle}
                        onChange={(e) => setDirectHandle(e.target.value)}
                        placeholder="handle"
                        className="h-8 rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
                      />
                      <input
                        type="password"
                        value={directPassword}
                        onChange={(e) => setDirectPassword(e.target.value)}
                        placeholder="Password (6+ chars)"
                        className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
                      />
                      <div className="flex gap-1.5">
                        <select
                          value={directRole}
                          onChange={(e) => setDirectRole(e.target.value as HubUserRole)}
                          className="h-8 flex-1 rounded-lg border border-border bg-background px-2 text-xs text-foreground"
                        >
                          <option value="member">Member</option>
                          <option value="admin">Admin</option>
                        </select>
                        <button
                          type="submit"
                          disabled={busy}
                          className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#D9531E] px-2.5 text-xs font-medium text-white"
                        >
                          <Plus className="size-3" />
                          Create
                        </button>
                      </div>
                    </form>
                  ) : null}

                  <div className="space-y-1.5">
                    {users.map((u) => {
                      const online = onlineUserIds.includes(u.id) || u.online
                      return (
                        <div
                          key={u.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2 text-xs"
                        >
                          <div className="flex items-center gap-2.5">
                            <span
                              className="relative flex size-7 items-center justify-center rounded-full text-[11px] font-semibold text-white"
                              style={{ backgroundColor: u.avatarColor }}
                            >
                              {u.name.slice(0, 1).toUpperCase()}
                              <span
                                className={cn(
                                  'absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-background',
                                  online ? 'bg-emerald-400' : 'bg-zinc-500'
                                )}
                              />
                            </span>
                            <div>
                              <div className="flex items-center gap-1.5">
                                <span className="font-medium text-foreground">{u.name}</span>
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  @{u.handle}
                                </span>
                                {u.pqIdentityFingerprint ? (
                                  <span
                                    className="inline-flex items-center gap-0.5 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-300"
                                    title={`Registered PQ identity: ${u.pqIdentityFingerprint}`}
                                  >
                                    <ShieldCheck className="size-2.5" />
                                    PQ Key
                                  </span>
                                ) : null}
                              </div>
                              <p className="text-[10px] text-muted-foreground">
                                Role: {u.role} {!u.active ? '| Disabled' : ''}
                              </p>
                            </div>
                          </div>

                          {isAdmin && u.id !== connection.userId ? (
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
                                className="h-7 rounded border border-border bg-card px-1.5 text-[11px] text-foreground"
                              >
                                <option value="member">Member</option>
                                <option value="admin">Admin</option>
                                <option value="owner">Owner</option>
                              </select>
                              <button
                                type="button"
                                onClick={() => void deleteUser(u.id)}
                                className="rounded border border-red-500/30 p-1 text-red-300 hover:bg-red-500/15"
                                title="Remove user"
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

          {/* TAB 4: DOWNLOAD & SELF-HOST STANDALONE SERVER */}
          {activeTab === 'download' ? (
            <div className="space-y-4">
              <div className="space-y-1">
                <h3 className="text-xs font-semibold text-foreground">
                  Download Standalone Harpia Hub Server
                </h3>
                <p className="text-xs text-muted-foreground">
                  Single lightweight Rust binary with embedded SQLite WAL and pure-Rust Post-Quantum
                  cryptography (ML-KEM-1024 + ML-DSA-87 + Argon2id). Runs anywhere on Linux, macOS,
                  or Windows with minimal memory.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {[
                  {
                    os: 'Linux',
                    arch: 'x86_64 & arm64 (VPS / Docker / Server)',
                    asset: 'harpia-hub-linux',
                    href: RELEASES_URL
                  },
                  {
                    os: 'macOS',
                    arch: 'Apple Silicon (arm64) & Intel',
                    asset: 'harpia-hub-macos',
                    href: RELEASES_URL
                  },
                  {
                    os: 'Windows',
                    arch: 'Windows 10/11 (x64 .exe)',
                    asset: 'harpia-hub-windows.exe',
                    href: RELEASES_URL
                  }
                ].map((item) => (
                  <a
                    key={item.os}
                    href={item.href}
                    target="_blank"
                    rel="noreferrer"
                    className="group flex flex-col justify-between rounded-lg border border-border bg-background/60 p-3.5 transition-colors hover:border-[#D9531E]/60 hover:bg-card"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-foreground">{item.os}</span>
                        <ExternalLink className="size-3.5 text-muted-foreground group-hover:text-[#D9531E]" />
                      </div>
                      <p className="text-[11px] text-muted-foreground">{item.arch}</p>
                    </div>
                    <div className="mt-3 flex items-center gap-1.5 text-[11px] font-medium text-[#F97316]">
                      <Download className="size-3" />
                      <span>Download on GitHub Releases</span>
                    </div>
                  </a>
                ))}
              </div>

              <div className="space-y-2 rounded-lg border border-border/70 bg-background/50 p-3.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Terminal className="size-3.5 text-[#D9531E]" />
                  <span>Quick Self-Host Commands</span>
                </div>

                {[
                  {
                    id: 'dl-bin',
                    label: 'Run standalone harpia-hub binary (VPS / dedicated host)',
                    cmd: 'harpia-hub --name "My Team Hub" --host 0.0.0.0 --port 4270 --public-url https://hub.yourdomain.com'
                  },
                  {
                    id: 'dl-cli',
                    label: 'Run using the built-in harpia CLI',
                    cmd: 'harpia hub serve --name "My Team Hub" --port 4270'
                  },
                  {
                    id: 'dl-cargo',
                    label: 'Build & install from source with Cargo',
                    cmd: 'cargo install --git https://github.com/Harpia-Studio/harpia harpia-hub'
                  },
                  {
                    id: 'dl-tunnels',
                    label: 'Detect Tailscale / ngrok URLs from CLI',
                    cmd: 'harpia hub tunnels --port 4270'
                  }
                ].map((snippet) => (
                  <div
                    key={snippet.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-card/60 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-[10px] text-muted-foreground">{snippet.label}</p>
                      <code className="block truncate text-[11px] text-foreground">
                        {snippet.cmd}
                      </code>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopy(snippet.id, snippet.cmd, snippet.label)}
                      className="shrink-0 rounded border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                    >
                      {copiedKey === snippet.id ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/40 px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Globe className="size-4 text-[#D9531E]" />
                  <span>
                    Compatible with Harpia Desktop today and upcoming Harpia Mobile &amp; Harpia Web
                    clients over the same Post-Quantum Hub protocol.
                  </span>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  )
}
