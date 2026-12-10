import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Lock, Plus, ShieldAlert, ShieldCheck, Trash2, Unlock } from 'lucide-react'
import { toast } from 'sonner'
import type { SudoRule, SudoSessionStatus } from '@harpia/protocol'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { SettingsBadge } from '../form-controls/SettingsFormControls'

const UNLOCK_TTL_OPTIONS = [
  { value: '900', label: '15 minutes' },
  { value: '3600', label: '1 hour' },
  { value: '14400', label: '4 hours' },
  { value: '28800', label: '8 hours' }
] as const

function formatRemaining(expiresAtMs: number | null): string {
  if (!expiresAtMs) return ''
  const diffSec = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000))
  const hours = Math.floor(diffSec / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  if (hours > 0) return `${hours}h ${mins}m left`
  return `${mins}m left`
}

export function ManagedSudoPane(): React.JSX.Element {
  const [status, setStatus] = useState<SudoSessionStatus | null>(null)
  const [rules, setRules] = useState<SudoRule[]>([])
  const [togglingEnabled, setTogglingEnabled] = useState(false)
  const [unlockOpen, setUnlockOpen] = useState(false)
  const [unlockPassword, setUnlockPassword] = useState('')
  const [unlockTtl, setUnlockTtl] = useState('3600')
  const [unlockBusy, setUnlockBusy] = useState(false)

  const [addOpen, setAddOpen] = useState(false)
  const [ruleLabel, setRuleLabel] = useState('')
  const [ruleExecutable, setRuleExecutable] = useState('')
  const [ruleArgs, setRuleArgs] = useState('')
  const [ruleAllowExtra, setRuleAllowExtra] = useState(false)
  const [addBusy, setAddBusy] = useState(false)

  const reload = useCallback(async () => {
    const api = window.api?.managedSudo
    if (!api) return
    try {
      const [st, list] = await Promise.all([api.status(), api.listRules()])
      setStatus(st)
      setRules(list)
    } catch {
      // Ignore transient load errors when backend is starting.
    }
  }, [])

  const [, setTick] = useState(0)

  useEffect(() => {
    void reload()
    const api = window.api?.managedSudo
    if (!api) return
    const off = api.onSessionChanged((evt) => {
      // Patch session status directly from push event payload without redundant RPC round-trips.
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              enabled: evt.enabled,
              unlocked: evt.unlocked,
              expiresAtMs: evt.expiresAtMs
            }
          : prev
      )
    })
    return () => off()
  }, [reload])

  useEffect(() => {
    if (!status?.unlocked || !status.expiresAtMs) return
    const timer = window.setInterval(() => setTick((n) => n + 1), 30_000)
    return () => window.clearInterval(timer)
  }, [status?.unlocked, status?.expiresAtMs])

  const handleSetEnabled = async (nextEnabled: boolean): Promise<void> => {
    const api = window.api?.managedSudo
    if (!api || togglingEnabled) return
    setTogglingEnabled(true)
    try {
      const next = await api.setEnabled(nextEnabled)
      setStatus(next)
      toast.success(
        nextEnabled
          ? 'Managed Sudo enabled.'
          : 'Managed Sudo disabled and RAM session zeroized.'
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTogglingEnabled(false)
    }
  }

  const handleUnlock = async (): Promise<void> => {
    const api = window.api?.managedSudo
    if (!api || !unlockPassword || unlockBusy) return
    setUnlockBusy(true)
    try {
      const next = await api.unlock({
        password: unlockPassword,
        ttlSeconds: Number(unlockTtl)
      })
      setStatus(next)
      setUnlockPassword('')
      setUnlockOpen(false)
      toast.success('Managed Sudo session unlocked in encrypted RAM.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setUnlockBusy(false)
    }
  }

  const handleLock = async (): Promise<void> => {
    const api = window.api?.managedSudo
    if (!api) return
    try {
      const next = await api.lock()
      setStatus(next)
      toast.success('Managed Sudo session locked and zeroized.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleAddRule = async (): Promise<void> => {
    const api = window.api?.managedSudo
    if (!api || addBusy) return
    const exec = ruleExecutable.trim()
    const label = ruleLabel.trim() || exec
    if (!exec) {
      toast.error('Executable is required.')
      return
    }
    const argsPrefix = ruleArgs
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0)

    setAddBusy(true)
    try {
      await api.addRule({
        label,
        executable: exec,
        argsPrefix,
        allowExtraArgs: ruleAllowExtra
      })
      setRuleLabel('')
      setRuleExecutable('')
      setRuleArgs('')
      setRuleAllowExtra(false)
      setAddOpen(false)
      await reload()
      toast.success(`Pre-authorized sudo rule "${label}" saved.`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setAddBusy(false)
    }
  }

  const handleToggleRule = async (rule: SudoRule): Promise<void> => {
    const api = window.api?.managedSudo
    if (!api) return
    try {
      await api.toggleRule(rule.id, !rule.enabled)
      await reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDeleteRule = async (rule: SudoRule): Promise<void> => {
    const api = window.api?.managedSudo
    if (!api) return
    try {
      await api.deleteRule(rule.id)
      await reload()
      toast.success(`Deleted sudo rule "${rule.label}".`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const isEnabled = status?.enabled ?? false

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4 rounded-md border border-border/60 bg-card/60 px-3.5 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <ShieldAlert
            className={`mt-0.5 size-4 shrink-0 ${isEnabled ? 'text-amber-400' : 'text-muted-foreground'}`}
          />
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">Enable Managed Sudo</span>
              <SettingsBadge tone={isEnabled ? 'accent' : 'muted'}>
                {isEnabled ? 'Enabled' : 'Disabled'}
              </SettingsBadge>
            </div>
            <p className="text-xs text-muted-foreground">
              Allow agents to request elevated execution through{' '}
              <code className="font-mono">harpia sudo run -- &lt;cmd&gt;</code> with pre-authorized
              rules and interactive Harpia approval modals. Turning this off immediately zeroizes
              any active RAM session.
            </p>
          </div>
        </div>
        <Switch
          checked={isEnabled}
          disabled={togglingEnabled || status === null}
          onCheckedChange={(checked) => void handleSetEnabled(checked)}
          aria-label="Enable Managed Sudo"
        />
      </div>

      {status?.osSudoCachedWarning ? (
        <div className="flex items-start gap-2.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" />
          <div className="space-y-0.5">
            <p className="font-medium text-amber-300">OS sudo cache detected</p>
            <p className="text-amber-200/80">{status.osSudoCachedWarning}</p>
          </div>
        </div>
      ) : null}

      <div className={`space-y-3 ${isEnabled ? '' : 'pointer-events-none opacity-55'}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border/60 bg-card/50 px-3 py-2.5">
          <div className="flex min-w-0 items-start gap-2">
            {status?.unlocked ? (
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-400" />
            ) : (
              <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">Encrypted RAM sudo session</span>
                <SettingsBadge tone={status?.unlocked ? 'accent' : 'muted'}>
                  {status?.unlocked
                    ? `Unlocked · ${formatRemaining(status.expiresAtMs)}`
                    : 'Locked'}
                </SettingsBadge>
              </div>
              <p className="text-xs text-muted-foreground">
                Password is sealed in RAM with an ephemeral AES-256-GCM key, never written to disk,
                and executed with <code className="font-mono">sudo -k</code> so zero OS cache
                remains.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {status?.unlocked ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!isEnabled}
                onClick={() => void handleLock()}
              >
                <Lock className="mr-1.5 size-3.5" />
                Lock
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!isEnabled}
                onClick={() => setUnlockOpen(true)}
              >
                <Unlock className="mr-1.5 size-3.5" />
                Unlock
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!isEnabled}
              onClick={() => setAddOpen(true)}
            >
              <Plus className="mr-1.5 size-3.5" />
              Add rule
            </Button>
          </div>
        </div>

      {rules.length === 0 ? (
        <div className="rounded-md border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground">
          No pre-authorized sudo rules yet. Every <code className="font-mono">harpia sudo</code>{' '}
          request will open an approval modal in Harpia.
        </div>
      ) : (
        <div className="divide-y divide-border/50 rounded-md border border-border/60 bg-card/30">
          {rules.map((rule) => (
            <div key={rule.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="truncate text-xs font-medium text-foreground">{rule.label}</span>
                  {rule.allowExtraArgs ? (
                    <SettingsBadge tone="muted">+ extra args</SettingsBadge>
                  ) : null}
                  {!rule.enabled ? <SettingsBadge tone="muted">Paused</SettingsBadge> : null}
                </div>
                <p className="truncate font-mono text-2xs text-muted-foreground">
                  {rule.executable}
                  {rule.argsPrefix.length > 0 ? ` ${rule.argsPrefix.join(' ')}` : ''}
                  {rule.allowExtraArgs ? ' …' : ''} · {rule.useCount} runs
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-2xs"
                  onClick={() => void handleToggleRule(rule)}
                >
                  {rule.enabled ? 'Pause' : 'Enable'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 text-muted-foreground hover:text-destructive"
                  onClick={() => void handleDeleteRule(rule)}
                  aria-label={`Delete ${rule.label}`}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      </div>

      <Dialog open={unlockOpen} onOpenChange={setUnlockOpen}>
        <DialogContent surface="security" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm">Unlock Managed Sudo Session</DialogTitle>
            <DialogDescription className="text-xs">
              Your sudo password is verified via <code className="font-mono">sudo -k</code> and
              sealed in memory with an ephemeral AES-256-GCM key. It is never written to disk.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <Input
              type="password"
              autoFocus
              placeholder="Sudo password"
              value={unlockPassword}
              onChange={(e) => setUnlockPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !unlockBusy) {
                  e.preventDefault()
                  void handleUnlock()
                }
              }}
              disabled={unlockBusy}
            />
            <Select value={unlockTtl} onValueChange={setUnlockTtl} disabled={unlockBusy}>
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {UNLOCK_TTL_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    Auto-lock after {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setUnlockOpen(false)}
              disabled={unlockBusy}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleUnlock()}
              disabled={unlockBusy || !unlockPassword}
            >
              {unlockBusy ? 'Verifying...' : 'Unlock'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm">Add Pre-Authorized Sudo Rule</DialogTitle>
            <DialogDescription className="text-xs">
              Shells, interpreters, and privilege files are hard-denied and cannot be pre-authorized.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1 text-xs">
            <div className="space-y-1">
              <label className="text-2xs font-medium text-muted-foreground">Label</label>
              <Input
                placeholder="e.g. Restart nginx"
                value={ruleLabel}
                onChange={(e) => setRuleLabel(e.target.value)}
                disabled={addBusy}
              />
            </div>
            <div className="space-y-1">
              <label className="text-2xs font-medium text-muted-foreground">
                Executable (name or trusted /usr/bin path)
              </label>
              <Input
                placeholder="e.g. systemctl"
                value={ruleExecutable}
                onChange={(e) => setRuleExecutable(e.target.value)}
                disabled={addBusy}
              />
            </div>
            <div className="space-y-1">
              <label className="text-2xs font-medium text-muted-foreground">
                Arguments prefix (space-separated)
              </label>
              <Input
                placeholder="e.g. restart nginx"
                value={ruleArgs}
                onChange={(e) => setRuleArgs(e.target.value)}
                disabled={addBusy}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                checked={ruleAllowExtra}
                onChange={(e) => setRuleAllowExtra(e.target.checked)}
                disabled={addBusy}
                className="size-3.5 rounded border-border"
              />
              <span>Allow additional safe arguments after prefix</span>
            </label>
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAddOpen(false)}
              disabled={addBusy}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleAddRule()}
              disabled={addBusy || !ruleExecutable.trim()}
            >
              {addBusy ? 'Saving...' : 'Save rule'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
