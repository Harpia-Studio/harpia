import { useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  FileText,
  FileUp,
  Folder,
  FolderKanban,
  Globe,
  Loader2,
  ShieldCheck,
  X
} from 'lucide-react'
import { toast } from 'sonner'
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
import { Textarea } from '@/components/ui/textarea'
import { useTranslate } from '@/i18n/use-translate'
import type { Project } from '../../../../../shared/project/project-types'
import { normalizeSecretPathScope } from '../../../../../shared/project/secrets/secret-scope-matching'
import { SettingsBadge } from '../form-controls/SettingsFormControls'
import {
  bulkImportEnvToVault,
  parseDotenvPreview,
  type VaultEnvBulkImportScope
} from './shield-and-vault-rpc'

export type BulkEnvImportCompletedMeta = {
  scope: VaultEnvBulkImportScope
  projectId?: string
  folderScope?: string
}

type BulkEnvImportDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  projects: readonly Project[]
  onImported: (meta?: BulkEnvImportCompletedMeta) => Promise<void>
}

function isBulkImportScope(value: string): value is VaultEnvBulkImportScope {
  return value === 'global' || value === 'project' || value === 'folder'
}

function isDesktopRuntime(): boolean {
  const mode = (window as Window & { __HARPIA_RUNTIME_MODE__?: string }).__HARPIA_RUNTIME_MODE__
  return mode === 'desktop'
}

export function BulkEnvImportDialog({
  open,
  onOpenChange,
  projects,
  onImported
}: BulkEnvImportDialogProps): React.JSX.Element {
  const t = useTranslate()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [rawText, setRawText] = useState('')
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null)
  const [scope, setScope] = useState<VaultEnvBulkImportScope>('global')
  const [projectId, setProjectId] = useState<string>(projects[0]?.id ?? '')
  const [folderScope, setFolderScope] = useState('')
  const [overwrite, setOverwrite] = useState(false)
  const [busy, setBusy] = useState(false)
  const [importErrors, setImportErrors] = useState<string[]>([])

  const effectiveProjectId = projectId || projects[0]?.id || ''
  const selectedProject = useMemo(
    () => projects.find((project) => project.id === effectiveProjectId) ?? null,
    [projects, effectiveProjectId]
  )
  const folderSuggestions = useMemo(
    () => [
      ...new Set(
        (selectedProject?.members ?? [])
          .map((member) => (member.relativePath || member.displayName || '').trim())
          .filter(Boolean)
      )
    ],
    [selectedProject]
  )

  const preview = useMemo(() => parseDotenvPreview(rawText), [rawText])
  const canSubmit = !busy && (Boolean(selectedFilePath) || preview.names.length > 0)

  const resetSensitiveState = (): void => {
    setRawText('')
    setSelectedFilePath(null)
    setLoadedFileName(null)
    setImportErrors([])
  }

  const handleOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen) {
      resetSensitiveState()
    }
    onOpenChange(nextOpen)
  }

  const handlePickFile = async (): Promise<void> => {
    if (isDesktopRuntime() && typeof window.api?.shell?.pickAttachment === 'function') {
      try {
        const pickedPath = await window.api.shell.pickAttachment()
        if (!pickedPath) {
          return
        }
        setSelectedFilePath(pickedPath)
        setRawText('')
        setLoadedFileName(null)
        setImportErrors([])
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error))
      }
      return
    }
    fileInputRef.current?.click()
  }

  const handleBrowserFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>
  ): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) {
      return
    }
    try {
      const text = await file.text()
      setRawText(text)
      setLoadedFileName(file.name)
      setSelectedFilePath(null)
      setImportErrors([])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const handleScopeChange = (nextScope: VaultEnvBulkImportScope): void => {
    setScope(nextScope)
    if (nextScope === 'folder' && !folderScope.trim() && folderSuggestions[0]) {
      setFolderScope(folderSuggestions[0])
    }
  }

  const handleSubmit = async (): Promise<void> => {
    if (!selectedFilePath && preview.names.length === 0) {
      toast.error(
        t(
          'settings.secretsVault.bulkImportEmptyError',
          'Paste valid KEY=VALUE lines or select a .env file to import.'
        )
      )
      return
    }

    if ((scope === 'project' || scope === 'folder') && !effectiveProjectId) {
      toast.error(
        t('settings.secretsVault.selectProjectError', 'Select a target project.')
      )
      return
    }

    const normalizedFolder =
      scope === 'folder' ? normalizeSecretPathScope(folderScope) : undefined
    if (scope === 'folder' && !normalizedFolder) {
      toast.error(
        t(
          'settings.project.secrets.invalidFolderScope',
          'Enter a valid relative folder path (e.g. apps/api).'
        )
      )
      return
    }

    setBusy(true)
    setImportErrors([])
    try {
      const result = await bulkImportEnvToVault({
        ...(selectedFilePath ? { filePath: selectedFilePath } : { raw: rawText }),
        scope,
        ...(scope !== 'global' && effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(scope === 'folder' && normalizedFolder ? { folderScope: normalizedFolder } : {}),
        overwrite
      })

      toast.success(
        t(
          'settings.secretsVault.bulkImportSuccess',
          'Sealed vault import complete: {{imported}} imported, {{updated}} updated, {{skipped}} skipped.',
          {
            imported: result.importedCount,
            updated: result.updatedCount,
            skipped: result.skippedCount
          }
        )
      )

      await onImported({
        scope,
        ...(scope !== 'global' && effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(scope === 'folder' && normalizedFolder ? { folderScope: normalizedFolder } : {})
      })

      if (result.errors.length > 0) {
        setImportErrors(result.errors)
        setRawText('')
        setSelectedFilePath(null)
        setLoadedFileName(null)
        return
      }

      handleOpenChange(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-xl bg-[#0F1115] text-foreground">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="size-4 text-[#D9531E]" />
            {t('settings.secretsVault.bulkImportTitle', 'Bulk import .env to Sealed Vault')}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {t(
              'settings.secretsVault.bulkImportDescription',
              'Encrypt and seal environment variables directly into Harpia Vault with AES-256-GCM. Only variable names are previewed here.'
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2 rounded-md border border-border/60 bg-card/40 p-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">
                  {t('settings.secretsVault.scopeLabel', 'Scope')}
                </label>
                <Select
                  value={scope}
                  disabled={busy}
                  onValueChange={(value) => {
                    if (isBulkImportScope(value)) {
                      handleScopeChange(value)
                    }
                  }}
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="global">
                      <span className="flex items-center gap-1.5">
                        <Globe className="size-3.5" />
                        {t('settings.secretsVault.scopeGlobal', 'Global (all projects)')}
                      </span>
                    </SelectItem>
                    <SelectItem value="project" disabled={projects.length === 0}>
                      <span className="flex items-center gap-1.5">
                        <FolderKanban className="size-3.5" />
                        {t('settings.secretsVault.scopeProject', 'Project')}
                      </span>
                    </SelectItem>
                    <SelectItem value="folder" disabled={projects.length === 0}>
                      <span className="flex items-center gap-1.5">
                        <Folder className="size-3.5" />
                        {t('settings.secretsVault.scopeFolder', 'Folder')}
                      </span>
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {scope !== 'global' ? (
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    {t('settings.secretsVault.targetProjectLabel', 'Target project')}
                  </label>
                  <Select
                    value={effectiveProjectId}
                    disabled={busy || projects.length === 0}
                    onValueChange={setProjectId}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue
                        placeholder={t('settings.secretsVault.selectProject', 'Select project')}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {projects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.displayName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
            </div>

            {scope === 'folder' ? (
              <div className="space-y-1.5 pt-1">
                <label className="text-xs font-medium text-muted-foreground">
                  {t('settings.project.secrets.folderPathLabel', 'Folder scope')}
                </label>
                <Input
                  value={folderScope}
                  disabled={busy}
                  onChange={(event) => setFolderScope(event.target.value)}
                  placeholder={t(
                    'settings.secretsVault.bulkImportFolderPlaceholder',
                    'apps/api or services/worker'
                  )}
                  className="h-8 font-mono text-xs"
                />
                {folderSuggestions.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {folderSuggestions.map((suggestion) => (
                      <Button
                        key={suggestion}
                        type="button"
                        size="xs"
                        variant={folderScope === suggestion ? 'secondary' : 'outline'}
                        disabled={busy}
                        onClick={() => setFolderScope(suggestion)}
                      >
                        {suggestion}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-medium text-foreground">
                {t('settings.secretsVault.bulkImportInputLabel', '.env content or file')}
              </label>
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".env,.env.*,text/plain"
                  className="hidden"
                  onChange={(event) => void handleBrowserFileChange(event)}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handlePickFile()}
                >
                  <FileUp className="mr-1 size-3.5" />
                  {t('settings.secretsVault.bulkImportLoadFile', 'Load .env file')}
                </Button>
              </div>
            </div>

            {selectedFilePath ? (
              <div className="flex items-center justify-between gap-2 rounded-md border border-[#D9531E]/40 bg-[#D9531E]/10 px-3 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <FileText className="size-3.5 shrink-0 text-[#D9531E]" />
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs text-foreground">
                      {selectedFilePath}
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      {t(
                        'settings.secretsVault.bulkImportHostFileHint',
                        'Will be read and sealed directly by the Harpia host process.'
                      )}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t('settings.secretsVault.clearFileAria', 'Clear selected file')}
                  onClick={() => setSelectedFilePath(null)}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            ) : null}

            <Textarea
              variant="code"
              rows={6}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              value={rawText}
              onChange={(event) => {
                setRawText(event.target.value)
                if (selectedFilePath) {
                  setSelectedFilePath(null)
                }
                if (loadedFileName) {
                  setLoadedFileName(null)
                }
              }}
              placeholder={t(
                'settings.secretsVault.bulkImportPlaceholder',
                'DATABASE_URL=...\nSTRIPE_SECRET_KEY=...\nexport OPENAI_API_KEY=...'
              )}
              className="max-h-44 font-mono text-xs"
            />

            {loadedFileName ? (
              <p className="text-2xs text-muted-foreground">
                {t('settings.secretsVault.loadedFileLabel', 'Loaded from {{name}}', {
                  name: loadedFileName
                })}
              </p>
            ) : null}
          </div>

          {preview.names.length > 0 || preview.skippedCount > 0 ? (
            <div className="space-y-2 rounded-md border border-border/60 bg-background/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  {t('settings.secretsVault.bulkImportPreviewTitle', 'Detected variable names')}
                  <SettingsBadge tone="accent">{preview.names.length}</SettingsBadge>
                </div>
                <span className="text-2xs text-muted-foreground">
                  {t(
                    'settings.secretsVault.bulkImportValuesHidden',
                    'Values hidden and never logged'
                  )}
                </span>
              </div>

              {preview.names.length > 0 ? (
                <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                  {preview.names.map((name) => (
                    <span
                      key={name}
                      className="rounded border border-border/60 bg-card/80 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                    >
                      {name}
                    </span>
                  ))}
                </div>
              ) : null}

              {preview.skippedCount > 0 ? (
                <p className="text-2xs text-muted-foreground">
                  {t(
                    'settings.secretsVault.bulkImportSkippedPreview',
                    '{{count}} invalid or non-KEY=VALUE line(s) will be ignored.',
                    { count: preview.skippedCount }
                  )}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-card/40 px-3 py-2.5">
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-medium text-foreground">
                {t('settings.secretsVault.bulkImportOverwriteLabel', 'Overwrite existing secrets')}
              </div>
              <p className="text-2xs text-muted-foreground">
                {t(
                  'settings.secretsVault.bulkImportOverwriteDesc',
                  'Replace existing sealed values with matching variable names instead of skipping them.'
                )}
              </p>
            </div>
            <Switch
              checked={overwrite}
              disabled={busy}
              onCheckedChange={setOverwrite}
              aria-label={t(
                'settings.secretsVault.bulkImportOverwriteLabel',
                'Overwrite existing secrets'
              )}
            />
          </div>

          {importErrors.length > 0 ? (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0 space-y-1">
                <div className="font-medium">
                  {t(
                    'settings.secretsVault.bulkImportPartialErrors',
                    'Some entries could not be imported:'
                  )}
                </div>
                <ul className="list-disc space-y-0.5 pl-4 text-2xs">
                  {importErrors.map((err, idx) => (
                    <li key={`${idx}-${err}`}>{err}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => handleOpenChange(false)}
          >
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canSubmit}
            className="bg-[#D9531E] text-white hover:bg-[#D9531E]/90"
            onClick={() => void handleSubmit()}
          >
            {busy ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <ShieldCheck className="mr-1.5 size-3.5" />}
            {t('settings.secretsVault.bulkImportSubmit', 'Import to Sealed Vault')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
