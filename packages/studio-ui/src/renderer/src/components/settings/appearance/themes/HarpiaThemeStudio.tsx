import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Copy,
  Download,
  Monitor,
  Moon,
  Palette,
  Save,
  Sliders,
  Sun,
  Trash2
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import type { GlobalSettings } from '../../../../../../shared/settings/global-settings-types'
import {
  ALL_BUILTIN_PRESETS,
  BUILTIN_DARK_PRESETS,
  BUILTIN_LIGHT_PRESETS,
  HARPIA_PALETTE_FIELDS,
  applyHarpiaPresetToDocument,
  contrastRatio,
  decodeThemeShareCode,
  encodeThemeShareCode,
  normalizeHexColor,
  readHarpiaThemePreferences,
  resolveActiveHarpiaPreset,
  subscribeHarpiaThemePreferences,
  writeHarpiaThemePreferences,
  type HarpiaBaseMode,
  type HarpiaPaletteColors,
  type HarpiaThemePreferences,
  type HarpiaThemePreset
} from '@/app-shell/appearance/harpia-theme-presets'

type ThemeSelectorMode = 'dark' | 'light' | 'system' | 'custom'

function resolveSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function useHarpiaThemePreferences(): [
  HarpiaThemePreferences,
  (updater: (prev: HarpiaThemePreferences) => HarpiaThemePreferences) => void
] {
  const [prefs, setPrefs] = useState<HarpiaThemePreferences>(readHarpiaThemePreferences)

  useEffect(() => {
    return subscribeHarpiaThemePreferences(() => {
      setPrefs(readHarpiaThemePreferences())
    })
  }, [])

  const updatePrefs = useCallback(
    (updater: (prev: HarpiaThemePreferences) => HarpiaThemePreferences) => {
      const current = readHarpiaThemePreferences()
      const next = updater(current)
      writeHarpiaThemePreferences(next)
      setPrefs(next)
    },
    []
  )

  return [prefs, updatePrefs]
}

function PaletteSwatchStrip({ colors }: { colors: HarpiaPaletteColors }): React.JSX.Element {
  const chips = [colors.canvas, colors.background, colors.surface, colors.accent]
  return (
    <span className="inline-flex shrink-0 items-center gap-1" aria-hidden="true">
      {chips.map((hex, idx) => (
        <span
          key={idx}
          className="size-3.5 rounded-full outline outline-1 -outline-offset-1 outline-black/15 dark:outline-white/15"
          style={{ backgroundColor: hex }}
        />
      ))}
    </span>
  )
}

type HexTokenInputRowProps = {
  fieldKey: keyof HarpiaPaletteColors
  label: string
  hint: string
  value: string
  onValidHex: (key: keyof HarpiaPaletteColors, hex: string) => void
}

function HexTokenInputRow({
  fieldKey,
  label,
  hint,
  value,
  onValidHex
}: HexTokenInputRowProps): React.JSX.Element {
  const [draftText, setDraftText] = useState(value)
  const [invalid, setInvalid] = useState(false)

  useEffect(() => {
    setDraftText(value)
    setInvalid(false)
  }, [value])

  const inputId = `harpia-hex-${fieldKey}`
  const errorId = `harpia-hex-err-${fieldKey}`

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/70 px-3 py-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <label className="relative flex size-8 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-md outline outline-1 -outline-offset-1 outline-black/15 focus-within:ring-2 focus-within:ring-harpia-rust focus-within:ring-offset-1 focus-within:ring-offset-background dark:outline-white/15">
          <input
            type="color"
            aria-label={`${label} color picker`}
            value={value}
            onChange={(e) => {
              const normalized = normalizeHexColor(e.target.value)
              if (normalized) {
                setDraftText(normalized)
                setInvalid(false)
                onValidHex(fieldKey, normalized)
              }
            }}
            className="absolute inset-0 size-12 -translate-x-2 -translate-y-2 cursor-pointer border-0 bg-transparent p-0"
          />
        </label>
        <div className="min-w-0 flex-1">
          <label htmlFor={inputId} className="block truncate text-xs font-medium text-foreground">
            {label}
          </label>
          <p className="truncate text-[11px] text-muted-foreground">{hint}</p>
        </div>
      </div>

      <div className="flex shrink-0 flex-col items-end">
        <input
          id={inputId}
          type="text"
          spellCheck={false}
          autoComplete="off"
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          value={draftText}
          onChange={(e) => {
            const raw = e.target.value
            setDraftText(raw)
            const normalized = normalizeHexColor(raw)
            if (normalized) {
              setInvalid(false)
              onValidHex(fieldKey, normalized)
            } else {
              setInvalid(raw.trim().length > 0)
            }
          }}
          onBlur={() => {
            const normalized = normalizeHexColor(draftText)
            if (normalized) {
              setDraftText(normalized)
              setInvalid(false)
              onValidHex(fieldKey, normalized)
            } else {
              setDraftText(value)
              setInvalid(false)
            }
          }}
          className={cn(
            'h-8 w-[92px] rounded-md border bg-card px-2 font-mono text-xs uppercase text-foreground outline-none focus-visible:ring-2 focus-visible:ring-harpia-rust',
            invalid ? 'border-destructive' : 'border-input'
          )}
        />
        {invalid ? (
          <span id={errorId} className="mt-0.5 text-[10px] text-destructive">
            Use #RRGGBB
          </span>
        ) : null}
      </div>
    </div>
  )
}

export type HarpiaThemeStudioProps = {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
  applyTheme: (theme: 'system' | 'dark' | 'light') => void
}

export function HarpiaThemeStudio({
  settings,
  updateSettings,
  applyTheme
}: HarpiaThemeStudioProps): React.JSX.Element {
  const [prefs, updatePrefs] = useHarpiaThemePreferences()
  const [importCode, setImportCode] = useState('')
  const [importError, setImportError] = useState<string | null>(null)
  const [importSuccess, setImportSuccess] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [savedToast, setSavedToast] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const saveTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    }
  }, [])

  const activeSelectorMode: ThemeSelectorMode = prefs.customModeActive ? 'custom' : settings.theme
  const effectiveBaseMode: HarpiaBaseMode = prefs.customModeActive
    ? prefs.customDraft.mode
    : settings.theme === 'light'
      ? 'light'
      : settings.theme === 'dark'
        ? 'dark'
        : resolveSystemPrefersDark()
          ? 'dark'
          : 'light'

  const activePreset = useMemo(
    () => resolveActiveHarpiaPreset(prefs, effectiveBaseMode),
    [prefs, effectiveBaseMode]
  )

  const handleSelectMode = useCallback(
    (mode: ThemeSelectorMode) => {
      if (mode === 'custom') {
        updatePrefs((prev) => {
          const next = { ...prev, customModeActive: true }
          applyHarpiaPresetToDocument(next.customDraft, { syncDocumentMode: true })
          return next
        })
        return
      }
      updatePrefs((prev) => {
        const next = { ...prev, customModeActive: false }
        const resolvedBase: HarpiaBaseMode =
          mode === 'light'
            ? 'light'
            : mode === 'dark'
              ? 'dark'
              : resolveSystemPrefersDark()
                ? 'dark'
                : 'light'
        const preset = resolveActiveHarpiaPreset(next, resolvedBase)
        applyHarpiaPresetToDocument(preset, { syncDocumentMode: false })
        return next
      })
      applyTheme(mode)
      updateSettings({ theme: mode })
    },
    [applyTheme, updatePrefs, updateSettings]
  )

  const handleSelectPreset = useCallback(
    (preset: HarpiaThemePreset) => {
      updatePrefs((prev) => {
        const next: HarpiaThemePreferences = {
          ...prev,
          customModeActive: false,
          darkPresetId: preset.mode === 'dark' ? preset.id : prev.darkPresetId,
          lightPresetId: preset.mode === 'light' ? preset.id : prev.lightPresetId
        }
        applyHarpiaPresetToDocument(preset, { syncDocumentMode: true })
        return next
      })
      if (settings.theme !== preset.mode && settings.theme !== 'system') {
        applyTheme(preset.mode)
        updateSettings({ theme: preset.mode })
      } else if (settings.theme === 'system') {
        const sysDark = resolveSystemPrefersDark()
        if ((preset.mode === 'dark') !== sysDark) {
          applyTheme(preset.mode)
          updateSettings({ theme: preset.mode })
        }
      }
    },
    [applyTheme, settings.theme, updatePrefs, updateSettings]
  )

  const handleUpdateDraftColor = useCallback(
    (key: keyof HarpiaPaletteColors, hex: string) => {
      updatePrefs((prev) => {
        const nextDraft: HarpiaThemePreset = {
          ...prev.customDraft,
          colors: { ...prev.customDraft.colors, [key]: hex }
        }
        const next: HarpiaThemePreferences = {
          ...prev,
          customModeActive: true,
          customDraft: nextDraft
        }
        applyHarpiaPresetToDocument(nextDraft, { syncDocumentMode: true })
        return next
      })
    },
    [updatePrefs]
  )

  const handleUpdateDraftName = useCallback(
    (name: string) => {
      updatePrefs((prev) => ({
        ...prev,
        customDraft: { ...prev.customDraft, name }
      }))
    },
    [updatePrefs]
  )

  const handleUpdateDraftBaseMode = useCallback(
    (mode: HarpiaBaseMode) => {
      updatePrefs((prev) => {
        const nextDraft: HarpiaThemePreset = { ...prev.customDraft, mode }
        const next: HarpiaThemePreferences = {
          ...prev,
          customModeActive: true,
          customDraft: nextDraft
        }
        applyHarpiaPresetToDocument(nextDraft, { syncDocumentMode: true })
        return next
      })
    },
    [updatePrefs]
  )

  const handleClonePresetIntoDraft = useCallback(
    (preset: HarpiaThemePreset) => {
      updatePrefs((prev) => {
        const nextDraft: HarpiaThemePreset = {
          id: 'custom-draft',
          name: `${preset.name} Custom`,
          description: 'User-defined custom HEX palette.',
          mode: preset.mode,
          builtIn: false,
          colors: { ...preset.colors }
        }
        const next: HarpiaThemePreferences = {
          ...prev,
          customModeActive: true,
          customDraft: nextDraft
        }
        applyHarpiaPresetToDocument(nextDraft, { syncDocumentMode: true })
        return next
      })
    },
    [updatePrefs]
  )

  const handleSaveCustomTheme = useCallback(() => {
    const cleanName = prefs.customDraft.name.trim() || 'My Custom Theme'
    updatePrefs((prev) => {
      const existingIdx = prev.savedCustomThemes.findIndex(
        (t) => t.name.toLowerCase() === cleanName.toLowerCase()
      )
      const savedEntry: HarpiaThemePreset = {
        ...prev.customDraft,
        id:
          existingIdx >= 0
            ? prev.savedCustomThemes[existingIdx].id
            : `custom-${Date.now().toString(36)}`,
        name: cleanName,
        description: 'Saved local custom palette.',
        builtIn: false,
        colors: { ...prev.customDraft.colors }
      }
      const nextSaved =
        existingIdx >= 0
          ? prev.savedCustomThemes.map((item, idx) => (idx === existingIdx ? savedEntry : item))
          : [savedEntry, ...prev.savedCustomThemes]
      return {
        ...prev,
        customModeActive: true,
        customDraft: savedEntry,
        savedCustomThemes: nextSaved
      }
    })
    setSavedToast(true)
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => setSavedToast(false), 2000)
  }, [prefs.customDraft.name, updatePrefs])

  const handleDeleteSavedTheme = useCallback(
    (themeId: string) => {
      updatePrefs((prev) => ({
        ...prev,
        savedCustomThemes: prev.savedCustomThemes.filter((t) => t.id !== themeId),
        darkPresetId: prev.darkPresetId === themeId ? BUILTIN_DARK_PRESETS[0].id : prev.darkPresetId,
        lightPresetId:
          prev.lightPresetId === themeId ? BUILTIN_LIGHT_PRESETS[0].id : prev.lightPresetId
      }))
    },
    [updatePrefs]
  )

  const handleCopyShareCode = useCallback(async (theme: HarpiaThemePreset, key: string) => {
    const code = encodeThemeShareCode(theme)
    let copied = false
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(code)
        copied = true
      } catch {
        copied = false
      }
    }
    if (!copied && typeof window !== 'undefined' && window.api?.ui?.writeClipboardText) {
      try {
        await window.api.ui.writeClipboardText(code)
        copied = true
      } catch {
        copied = false
      }
    }
    if (!copied) return
    setCopiedId(key)
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000)
  }, [])

  const handleApplyImportCode = useCallback(() => {
    setImportError(null)
    setImportSuccess(null)
    const decoded = decodeThemeShareCode(importCode)
    if (!decoded.ok) {
      setImportError(decoded.error)
      return
    }
    updatePrefs((prev) => {
      const next: HarpiaThemePreferences = {
        ...prev,
        customModeActive: true,
        customDraft: decoded.theme
      }
      applyHarpiaPresetToDocument(decoded.theme, { syncDocumentMode: true })
      return next
    })
    setImportCode('')
    setImportSuccess(`Loaded "${decoded.theme.name}". Click Save theme to keep it locally.`)
  }, [importCode, updatePrefs])

  const shareCodeForDraft = useMemo(
    () => encodeThemeShareCode(prefs.customDraft),
    [prefs.customDraft]
  )

  const primaryContrast = useMemo(
    () => contrastRatio(prefs.customDraft.colors.foreground, prefs.customDraft.colors.background),
    [prefs.customDraft.colors.foreground, prefs.customDraft.colors.background]
  )
  const mutedContrast = useMemo(
    () => contrastRatio(prefs.customDraft.colors.mutedForeground, prefs.customDraft.colors.surface),
    [prefs.customDraft.colors.mutedForeground, prefs.customDraft.colors.surface]
  )

  const modeOptions: readonly {
    value: ThemeSelectorMode
    label: string
    icon: React.ReactNode
  }[] = [
    { value: 'dark', label: 'Dark', icon: <Moon aria-hidden="true" className="size-3.5" /> },
    { value: 'light', label: 'Light', icon: <Sun aria-hidden="true" className="size-3.5" /> },
    { value: 'system', label: 'System', icon: <Monitor aria-hidden="true" className="size-3.5" /> },
    { value: 'custom', label: 'Custom', icon: <Sliders aria-hidden="true" className="size-3.5" /> }
  ]

  const darkCustomSaved = prefs.savedCustomThemes.filter((t) => t.mode === 'dark')
  const lightCustomSaved = prefs.savedCustomThemes.filter((t) => t.mode === 'light')
  const visibleVariations =
    effectiveBaseMode === 'dark'
      ? [...BUILTIN_DARK_PRESETS, ...darkCustomSaved]
      : [...BUILTIN_LIGHT_PRESETS, ...lightCustomSaved]

  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4">
      {/* Mode Selector Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">Theme &amp; Palette</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Choose a dark or light variation, or build and share your own offline HEX theme.
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label="Theme mode"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
            e.preventDefault()
            const idx = modeOptions.findIndex((m) => m.value === activeSelectorMode)
            const delta = e.key === 'ArrowRight' ? 1 : -1
            const nextIdx = (idx + delta + modeOptions.length) % modeOptions.length
            handleSelectMode(modeOptions[nextIdx].value)
            const radios = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')
            radios[nextIdx]?.focus()
          }}
          className="inline-flex max-w-full flex-wrap items-center rounded-lg border border-border bg-muted/60 p-0.5"
        >
          {modeOptions.map((opt) => {
            const active = activeSelectorMode === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                tabIndex={active ? 0 : -1}
                aria-checked={active}
                onClick={() => handleSelectMode(opt.value)}
                className={cn(
                  'inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                  active
                    ? 'bg-harpia-rust-soft text-foreground ring-1 ring-harpia-rust-ring'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {opt.icon}
                <span>{opt.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Variations Grid (when Dark, Light, or System is active) */}
      {!prefs.customModeActive ? (
        <div className="space-y-3 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {effectiveBaseMode === 'dark' ? 'Dark variations' : 'Light variations'}
            </p>
            <button
              type="button"
              onClick={() => handleSelectMode('custom')}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-harpia-rust-ink outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
            >
              <Palette aria-hidden="true" className="size-3.5" />
              <span>Create or import custom palette</span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {visibleVariations.map((preset) => {
              const selected = activePreset.id === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => handleSelectPreset(preset)}
                  className={cn(
                    'flex flex-col gap-2 rounded-lg border p-3 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                    selected
                      ? 'border-harpia-rust-ring bg-harpia-rust-soft'
                      : 'border-border bg-background/70 hover:border-input hover:bg-muted/60'
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
                      <span className="truncate">{preset.name}</span>
                      {!preset.builtIn ? (
                        <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          Custom
                        </span>
                      ) : null}
                    </span>
                    {selected ? (
                      <Check aria-hidden="true" className="size-3.5 shrink-0 text-harpia-rust-ink" />
                    ) : (
                      <PaletteSwatchStrip colors={preset.colors} />
                    )}
                  </div>
                  <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                    {preset.description}
                  </p>
                  {selected ? (
                    <div className="pt-0.5">
                      <PaletteSwatchStrip colors={preset.colors} />
                    </div>
                  ) : null}
                </button>
              )
            })}
          </div>
        </div>
      ) : (
        /* Custom Theme Studio */
        <div className="space-y-4 border-t border-border pt-4">
          {/* Name + Base Mode + Clone Preset */}
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-[200px] flex-1">
              <label
                htmlFor="harpia-custom-theme-name"
                className="block text-xs font-medium text-foreground"
              >
                Custom theme name
              </label>
              <input
                id="harpia-custom-theme-name"
                type="text"
                maxLength={40}
                value={prefs.customDraft.name}
                onChange={(e) => handleUpdateDraftName(e.target.value)}
                placeholder="e.g. Graphite Ember"
                className="mt-1 h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground outline-none focus-visible:border-harpia-rust focus-visible:ring-2 focus-visible:ring-harpia-rust/40"
              />
            </div>

            <div>
              <span className="block text-xs font-medium text-foreground">Base mode</span>
              <div
                role="radiogroup"
                aria-label="Custom theme base mode"
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
                  e.preventDefault()
                  const modes = ['dark', 'light'] as const
                  const nextIdx = prefs.customDraft.mode === 'dark' ? 1 : 0
                  handleUpdateDraftBaseMode(modes[nextIdx])
                  const radios = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                  radios[nextIdx]?.focus()
                }}
                className="mt-1 inline-flex max-w-full flex-wrap items-center rounded-lg border border-border bg-muted/60 p-0.5"
              >
                {(['dark', 'light'] as const).map((m) => {
                  const active = prefs.customDraft.mode === m
                  return (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      tabIndex={active ? 0 : -1}
                      aria-checked={active}
                      onClick={() => handleUpdateDraftBaseMode(m)}
                      className={cn(
                        'min-h-8 rounded-md px-3 py-1 text-xs font-medium capitalize outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                        active
                          ? 'bg-harpia-rust-soft text-foreground ring-1 ring-harpia-rust-ring'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      {m}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Clone from built-in preset strip */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11px] font-medium text-muted-foreground">
              Start from:
            </span>
            {ALL_BUILTIN_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleClonePresetIntoDraft(preset)}
                className="inline-flex min-h-7 items-center gap-1.5 rounded-md border border-border bg-background/70 px-2 py-1 text-[11px] font-medium text-muted-foreground outline-none transition-colors duration-150 hover:border-input hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
              >
                <span
                  aria-hidden="true"
                  className="size-2.5 rounded-full outline outline-1 -outline-offset-1 outline-black/15 dark:outline-white/15"
                  style={{ backgroundColor: preset.colors.background }}
                />
                <span>{preset.name}</span>
              </button>
            ))}
          </div>

          {/* Live WCAG Contrast Status */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs">
            <span className="font-medium text-muted-foreground">Live readability check</span>
            <div className="flex flex-wrap items-center gap-3 tabular-nums">
              <span
                className={cn(
                  'font-medium',
                  primaryContrast >= 4.5 ? 'text-foreground' : 'text-destructive'
                )}
              >
                Primary text: {primaryContrast.toFixed(1)}:1{' '}
                {primaryContrast >= 4.5 ? '(AA)' : '(Low contrast)'}
              </span>
              <span
                className={cn(
                  'font-medium',
                  mutedContrast >= 4.5 ? 'text-muted-foreground' : 'text-destructive'
                )}
              >
                Muted text: {mutedContrast.toFixed(1)}:1{' '}
                {mutedContrast >= 4.5 ? '(AA)' : '(Low contrast)'}
              </span>
            </div>
          </div>

          {/* 8 HEX Token Editors */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {HARPIA_PALETTE_FIELDS.map((field) => (
              <HexTokenInputRow
                key={field.key}
                fieldKey={field.key}
                label={field.label}
                hint={field.hint}
                value={prefs.customDraft.colors[field.key]}
                onValidHex={handleUpdateDraftColor}
              />
            ))}
          </div>

          {/* Save + Share Offline Code */}
          <div className="space-y-2.5 rounded-lg border border-border bg-background/60 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-foreground">
                  Save locally &amp; share offline
                </p>
                <p className="text-[11px] text-muted-foreground">
                  Share codes contain your full HEX palette with zero servers or accounts required.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveCustomTheme}
                  className="inline-flex min-h-8 min-w-[116px] items-center justify-center gap-1.5 rounded-lg bg-harpia-rust-fill px-3 py-1.5 text-xs font-semibold text-white outline-none transition-colors duration-150 hover:bg-harpia-rust focus-visible:ring-2 focus-visible:ring-harpia-rust focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none"
                >
                  {savedToast ? (
                    <>
                      <Check aria-hidden="true" className="size-3.5" />
                      <span>Saved</span>
                    </>
                  ) : (
                    <>
                      <Save aria-hidden="true" className="size-3.5" />
                      <span>Save theme</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyShareCode(prefs.customDraft, 'draft')}
                  className="inline-flex min-h-8 min-w-[132px] items-center justify-center gap-1.5 rounded-lg border border-input bg-card px-3 py-1.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
                >
                  {copiedId === 'draft' ? (
                    <>
                      <Check aria-hidden="true" className="size-3.5 text-harpia-rust-ink" />
                      <span>Code copied</span>
                    </>
                  ) : (
                    <>
                      <Copy aria-hidden="true" className="size-3.5" />
                      <span>Copy share code</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <input
              type="text"
              readOnly
              aria-label="Offline theme share code"
              value={shareCodeForDraft}
              onFocus={(e) => e.currentTarget.select()}
              className="h-8 w-full rounded-md border border-border bg-card px-2.5 font-mono text-[11px] text-muted-foreground outline-none focus-visible:border-harpia-rust focus-visible:text-foreground"
            />
          </div>

          {/* Import Offline Share Code */}
          <div className="space-y-2 rounded-lg border border-border bg-background/60 p-3">
            <label
              htmlFor="harpia-import-theme-code"
              className="block text-xs font-semibold text-foreground"
            >
              Import theme from code
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="harpia-import-theme-code"
                type="text"
                value={importCode}
                onChange={(e) => {
                  setImportCode(e.target.value)
                  if (importError) setImportError(null)
                  if (importSuccess) setImportSuccess(null)
                }}
                aria-invalid={Boolean(importError) || undefined}
                aria-describedby={importError ? 'harpia-import-theme-error' : undefined}
                placeholder="Paste HARPIA-THEME-V1:... code here"
                className="h-9 min-w-[200px] flex-1 rounded-lg border border-input bg-card px-3 font-mono text-xs text-foreground placeholder:font-sans placeholder:text-muted-foreground outline-none focus-visible:border-harpia-rust focus-visible:ring-2 focus-visible:ring-harpia-rust/40"
              />
              <button
                type="button"
                onClick={handleApplyImportCode}
                className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg border border-input bg-card px-3 py-1.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
              >
                <Download aria-hidden="true" className="size-3.5" />
                <span>Apply code</span>
              </button>
            </div>
            {importError ? (
              <p
                id="harpia-import-theme-error"
                role="alert"
                className="text-xs text-destructive"
              >
                {importError}
              </p>
            ) : null}
            {importSuccess ? (
              <p role="status" aria-live="polite" className="text-xs text-harpia-rust-ink">
                {importSuccess}
              </p>
            ) : null}
          </div>

          {/* Saved Local Custom Themes */}
          {prefs.savedCustomThemes.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                Saved custom themes ({prefs.savedCustomThemes.length})
              </p>
              <div className="space-y-1.5">
                {prefs.savedCustomThemes.map((saved) => {
                  const isEditing = prefs.customDraft.id === saved.id
                  return (
                    <div
                      key={saved.id}
                      className={cn(
                        'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2',
                        isEditing
                          ? 'border-harpia-rust-ring bg-harpia-rust-soft'
                          : 'border-border bg-background/70'
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          updatePrefs((prev) => {
                            const next: HarpiaThemePreferences = {
                              ...prev,
                              customModeActive: true,
                              customDraft: { ...saved, colors: { ...saved.colors } }
                            }
                            applyHarpiaPresetToDocument(saved, { syncDocumentMode: true })
                            return next
                          })
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-harpia-rust rounded-md"
                      >
                        <PaletteSwatchStrip colors={saved.colors} />
                        <span className="truncate text-xs font-semibold text-foreground">
                          {saved.name}
                        </span>
                        <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium capitalize text-muted-foreground">
                          {saved.mode}
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleCopyShareCode(saved, saved.id)}
                          aria-label={`Copy share code for ${saved.name}`}
                          className="inline-flex min-h-7 items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust"
                        >
                          {copiedId === saved.id ? (
                            <>
                              <Check aria-hidden="true" className="size-3 text-harpia-rust-ink" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy aria-hidden="true" className="size-3" />
                              <span>Share</span>
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteSavedTheme(saved.id)}
                          aria-label={`Delete saved theme ${saved.name}`}
                          className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-card text-muted-foreground outline-none hover:border-destructive/50 hover:text-destructive focus-visible:ring-2 focus-visible:ring-harpia-rust"
                        >
                          <Trash2 aria-hidden="true" className="size-3.5" />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
