import { useCallback, useEffect, useState } from 'react'
import { KeyRound, Terminal } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import type { AgentSecretSandboxStatus } from '../../../../../shared/agent-secrets/agent-secret-sandbox'
import type { AgentSecretShieldConfig } from '../../../../../shared/agent-secrets/file-protection-rules'
import { ApiKeysPane } from '../api-keys/ApiKeysPane'
import { CliVaultPane } from '../cli-vault/CliVaultPane'
import { AgentFileProtectionCard } from './AgentFileProtectionCard'
import { AgentSecretShieldInfoDialog } from './AgentSecretShieldInfoDialog'
import { SecretsEnvironmentManager } from './SecretsEnvironmentManager'
import {
  deriveShieldModeFromSandboxStatus,
  getShieldMode,
  setShieldMode,
  type ShieldMode,
  type ShieldModeStatus
} from './shield-and-vault-rpc'

export function SecretsVaultPane(): React.JSX.Element {
  const t = useTranslate()
  const [shield, setShield] = useState<AgentSecretSandboxStatus | null>(null)
  const [shieldModeStatus, setShieldModeStatus] = useState<ShieldModeStatus | null>(null)
  const [savingShield, setSavingShield] = useState(false)
  const [shieldInfoOpen, setShieldInfoOpen] = useState(false)

  const reloadShield = useCallback(async () => {
    const [sandboxResult, modeResult] = await Promise.allSettled([
      window.api?.cliVault?.getShieldStatus ? window.api.cliVault.getShieldStatus() : Promise.resolve(null),
      getShieldMode()
    ])

    const sandboxStatus =
      sandboxResult.status === 'fulfilled' ? sandboxResult.value : null
    if (sandboxStatus !== null) {
      setShield(sandboxStatus)
    }

    if (modeResult.status === 'fulfilled') {
      setShieldModeStatus(modeResult.value)
    } else if (sandboxStatus !== null) {
      setShieldModeStatus(deriveShieldModeFromSandboxStatus(sandboxStatus))
    }
  }, [])

  useEffect(() => {
    void reloadShield()
  }, [reloadShield])

  const handleSelectShieldMode = async (mode: ShieldMode): Promise<void> => {
    if (savingShield) {
      return
    }
    setSavingShield(true)
    try {
      const updatedMode = await setShieldMode(mode)
      setShieldModeStatus(updatedMode)

      if (window.api?.cliVault?.updateShieldConfig) {
        const syncedSandbox = await window.api.cliVault.updateShieldConfig({
          softScrubEnabled: updatedMode.softScrubEnabled,
          enabled: updatedMode.hardOsEnabled
        })
        setShield(syncedSandbox)
      }

      if (updatedMode.mode === 'soft-scrub') {
        toast.success(
          t(
            'settings.secretsVault.softScrubModeToast',
            'Shield mode set to Soft + Scrub. Secrets are hidden from agent env and scrubbed from output.'
          )
        )
      } else if (updatedMode.mode === 'hard-os') {
        toast.success(
          t(
            'settings.secretsVault.shieldEnabledToast',
            'Surgical Hard OS protection enabled for new agent sessions.'
          )
        )
      } else {
        toast.success(
          t(
            'settings.secretsVault.shieldRollbackToast',
            'Agent shield disabled. Harpia-managed hooks removed while preserving user hooks.'
          )
        )
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingShield(false)
    }
  }

  const handleUpdateShieldConfig = async (
    patch: Partial<AgentSecretShieldConfig>
  ): Promise<void> => {
    if (!window.api?.cliVault?.updateShieldConfig || savingShield) {
      return
    }
    setSavingShield(true)
    try {
      const updated = await window.api.cliVault.updateShieldConfig(patch)
      setShield(updated)
      if (patch.enabled !== undefined || patch.softScrubEnabled !== undefined) {
        setShieldModeStatus(deriveShieldModeFromSandboxStatus(updated))
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingShield(false)
    }
  }

  return (
    <div className="space-y-6">
      <AgentFileProtectionCard
        shield={shield}
        shieldModeStatus={shieldModeStatus}
        saving={savingShield}
        onSelectMode={handleSelectShieldMode}
        onUpdateConfig={handleUpdateShieldConfig}
        onOpenInfo={() => setShieldInfoOpen(true)}
      />

      <AgentSecretShieldInfoDialog
        open={shieldInfoOpen}
        onOpenChange={setShieldInfoOpen}
        hiddenPathsCount={shield?.hiddenPaths?.length ?? 0}
        backend={shield?.backend ?? 'sandbox'}
      />

      <div className="space-y-2.5">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <Terminal className="size-4 text-muted-foreground" />
          {t('settings.secretsVault.cliVaultHeading', 'CLI Vault')}
        </div>
        <CliVaultPane hideShieldCard />
      </div>

      <div className="space-y-2.5 border-t border-border/60 pt-5">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <KeyRound className="size-4 text-muted-foreground" />
          {t('settings.apiKeys.title', 'API keys')}
        </div>
        <ApiKeysPane hideGlobalSecrets />
      </div>

      <SecretsEnvironmentManager />
    </div>
  )
}
