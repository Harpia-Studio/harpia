import { applyDocumentTheme } from './document-theme'

export type HarpiaBaseMode = 'dark' | 'light'

export interface HarpiaPaletteColors {
  canvas: string
  background: string
  sidebar: string
  surface: string
  elevated: string
  foreground: string
  mutedForeground: string
  accent: string
}

export interface HarpiaThemePreset {
  id: string
  name: string
  description: string
  mode: HarpiaBaseMode
  colors: HarpiaPaletteColors
  builtIn: boolean
}

export interface HarpiaThemePreferences {
  /** Active dark preset ID (built-in or saved custom id). */
  darkPresetId: string
  /** Active light preset ID (built-in or saved custom id). */
  lightPresetId: string
  /** When true, applies customActiveTheme directly regardless of system/dark/light mode. */
  customModeActive: boolean
  /** Currently active custom theme draft / applied palette when customModeActive is true. */
  customDraft: HarpiaThemePreset
  /** Locally saved user-created or imported custom themes. */
  savedCustomThemes: HarpiaThemePreset[]
}

export const HARPIA_THEME_SHARE_PREFIX = 'HARPIA-THEME-V1:'
const STORAGE_KEY = 'harpia.themePreferences.v1'

export const HARPIA_PALETTE_FIELDS: readonly {
  key: keyof HarpiaPaletteColors
  label: string
  hint: string
}[] = [
  { key: 'canvas', label: 'Canvas / Frame', hint: 'Outer shell, titlebar, and footer' },
  { key: 'background', label: 'Background', hint: 'Main workspace and settings backdrop' },
  { key: 'sidebar', label: 'Sidebar', hint: 'Left navigation and worktree rail' },
  { key: 'surface', label: 'Surface / Card', hint: 'Cards, panels, and popovers' },
  { key: 'elevated', label: 'Elevated / Hover', hint: 'Muted fills, hover rows, pills' },
  { key: 'foreground', label: 'Primary Text', hint: 'Headings and main labels' },
  { key: 'mutedForeground', label: 'Muted Text', hint: 'Descriptions, hints, metadata' },
  { key: 'accent', label: 'Accent', hint: 'Switches, focus rings, active highlights' }
]

export const BUILTIN_DARK_PRESETS: readonly HarpiaThemePreset[] = [
  {
    id: 'harpia-graphite',
    name: 'Harpia Graphite',
    description: 'Lifted soft graphite dark mode tuned for bright rooms, with signature Rust accent.',
    mode: 'dark',
    builtIn: true,
    colors: {
      canvas: '#1D2024',
      background: '#22262B',
      sidebar: '#272C32',
      surface: '#2C3138',
      elevated: '#353B43',
      foreground: '#ECEFF2',
      mutedForeground: '#B4BAC2',
      accent: '#D9531E'
    }
  },
  {
    id: 'harpia-obsidian',
    name: 'Obsidian',
    description: 'Deep near-black surface for high-contrast OLED screens.',
    mode: 'dark',
    builtIn: true,
    colors: {
      canvas: '#08080A',
      background: '#0E0E11',
      sidebar: '#131317',
      surface: '#16161B',
      elevated: '#202027',
      foreground: '#F4F4F5',
      mutedForeground: '#94949E',
      accent: '#D9531E'
    }
  },
  {
    id: 'harpia-midnight',
    name: 'Midnight Slate',
    description: 'Cool slate-blue dark studio workbench.',
    mode: 'dark',
    builtIn: true,
    colors: {
      canvas: '#0E131D',
      background: '#131926',
      sidebar: '#182030',
      surface: '#1C2538',
      elevated: '#26324A',
      foreground: '#F1F5F9',
      mutedForeground: '#94A3B8',
      accent: '#E05A24'
    }
  },
  {
    id: 'harpia-espresso',
    name: 'Warm Espresso',
    description: 'Warm charcoal tones designed to reduce late-night glare.',
    mode: 'dark',
    builtIn: true,
    colors: {
      canvas: '#171412',
      background: '#1E1B18',
      sidebar: '#25211D',
      surface: '#292420',
      elevated: '#342E28',
      foreground: '#F5F2EE',
      mutedForeground: '#A69E95',
      accent: '#D9531E'
    }
  },
  {
    id: 'harpia-pine',
    name: 'Forest Pine',
    description: 'Muted evergreen graphite for calm focus sessions.',
    mode: 'dark',
    builtIn: true,
    colors: {
      canvas: '#131816',
      background: '#181F1C',
      sidebar: '#1E2623',
      surface: '#222B27',
      elevated: '#2B3631',
      foreground: '#EFF5F2',
      mutedForeground: '#93A69D',
      accent: '#D9531E'
    }
  }
]

export const BUILTIN_LIGHT_PRESETS: readonly HarpiaThemePreset[] = [
  {
    id: 'harpia-daylight',
    name: 'Harpia Daylight',
    description: 'Clean neutral studio gray with Rust accent.',
    mode: 'light',
    builtIn: true,
    colors: {
      canvas: '#E9E9EC',
      background: '#F7F7F8',
      sidebar: '#EFEFF1',
      surface: '#FFFFFF',
      elevated: '#E7E7EB',
      foreground: '#18181B',
      mutedForeground: '#5A5A63',
      accent: '#D9531E'
    }
  },
  {
    id: 'harpia-paper',
    name: 'Warm Paper',
    description: 'Soft warm paper surfaces for comfortable daytime reading.',
    mode: 'light',
    builtIn: true,
    colors: {
      canvas: '#EAE5DC',
      background: '#F7F4EE',
      sidebar: '#EFEBE2',
      surface: '#FDFBF7',
      elevated: '#E6E0D5',
      foreground: '#1F1D1A',
      mutedForeground: '#645E55',
      accent: '#C84715'
    }
  },
  {
    id: 'harpia-frost',
    name: 'Cool Frost',
    description: 'Crisp cool-white surfaces with high-clarity slate ink.',
    mode: 'light',
    builtIn: true,
    colors: {
      canvas: '#E3E9F0',
      background: '#F4F7FA',
      sidebar: '#EAF0F6',
      surface: '#FFFFFF',
      elevated: '#E0E7F0',
      foreground: '#0F172A',
      mutedForeground: '#475569',
      accent: '#C84715'
    }
  },
  {
    id: 'harpia-contrast-light',
    name: 'High Contrast',
    description: 'Pure white surfaces and deeper charcoal ink for bright rooms.',
    mode: 'light',
    builtIn: true,
    colors: {
      canvas: '#E0E0E5',
      background: '#FFFFFF',
      sidebar: '#F2F2F5',
      surface: '#FFFFFF',
      elevated: '#E4E4EA',
      foreground: '#09090B',
      mutedForeground: '#3F3F46',
      accent: '#B53D0E'
    }
  }
]

export const ALL_BUILTIN_PRESETS: readonly HarpiaThemePreset[] = [
  ...BUILTIN_DARK_PRESETS,
  ...BUILTIN_LIGHT_PRESETS
]

const HEX6_RE = /^#?[0-9a-fA-F]{6}$/
const HEX3_RE = /^#?[0-9a-fA-F]{3}$/

export function normalizeHexColor(input: string): string | null {
  const trimmed = input.trim()
  if (HEX6_RE.test(trimmed)) {
    return `#${trimmed.replace(/^#/, '').toUpperCase()}`
  }
  if (HEX3_RE.test(trimmed)) {
    const raw = trimmed.replace(/^#/, '').toUpperCase()
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`
  }
  return null
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = normalizeHexColor(hex) ?? '#1D1D20'
  const raw = normalized.slice(1)
  return [
    parseInt(raw.slice(0, 2), 16),
    parseInt(raw.slice(2, 4), 16),
    parseInt(raw.slice(4, 6), 16)
  ]
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  )
}

function mixHex(a: string, b: string, weightB: number): string {
  const [r1, g1, b1] = hexToRgb(a)
  const [r2, g2, b2] = hexToRgb(b)
  const w = Math.max(0, Math.min(1, weightB))
  return rgbToHex(r1 + (r2 - r1) * w, g1 + (g2 - g1) * w, b1 + (b2 - b1) * w)
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA)
  const l2 = relativeLuminance(hexB)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function deriveAccessibleAccentInk(accentHex: string, bgHex: string, mode: HarpiaBaseMode): string {
  if (contrastRatio(accentHex, bgHex) >= 4.6) {
    return accentHex
  }
  const target = mode === 'dark' ? '#FFFFFF' : '#09090B'
  for (let step = 1; step <= 15; step++) {
    const candidate = mixHex(accentHex, target, step * 0.06)
    if (contrastRatio(candidate, bgHex) >= 4.6) {
      return candidate
    }
  }
  return mixHex(accentHex, target, 0.92)
}

function deriveAccessibleAccentFill(accentHex: string): string {
  if (contrastRatio('#FFFFFF', accentHex) >= 4.5) {
    return accentHex
  }
  for (let step = 1; step <= 15; step++) {
    const candidate = mixHex(accentHex, '#000000', step * 0.06)
    if (contrastRatio('#FFFFFF', candidate) >= 4.5) {
      return candidate
    }
  }
  return mixHex(accentHex, '#000000', 0.9)
}

function sanitizeThemeName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Custom Theme'
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 40)
  return cleaned || 'Custom Theme'
}

export function createDefaultCustomDraft(fromPreset?: HarpiaThemePreset): HarpiaThemePreset {
  const base = fromPreset ?? BUILTIN_DARK_PRESETS[0]
  return {
    id: 'custom-draft',
    name: fromPreset ? `${fromPreset.name} Custom` : 'My Custom Theme',
    description: 'User-defined custom HEX color palette.',
    mode: base.mode,
    builtIn: false,
    colors: { ...base.colors }
  }
}

export function createDefaultThemePreferences(): HarpiaThemePreferences {
  return {
    darkPresetId: BUILTIN_DARK_PRESETS[0].id,
    lightPresetId: BUILTIN_LIGHT_PRESETS[0].id,
    customModeActive: false,
    customDraft: createDefaultCustomDraft(BUILTIN_DARK_PRESETS[0]),
    savedCustomThemes: []
  }
}

function isValidColorsObject(raw: unknown): raw is HarpiaPaletteColors {
  if (!raw || typeof raw !== 'object') return false
  const obj = raw as Record<string, unknown>
  for (const field of HARPIA_PALETTE_FIELDS) {
    if (typeof obj[field.key] !== 'string' || !normalizeHexColor(obj[field.key] as string)) {
      return false
    }
  }
  return true
}

function normalizeThemePreset(raw: unknown): HarpiaThemePreset | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const mode = obj.mode === 'light' ? 'light' : obj.mode === 'dark' ? 'dark' : null
  if (!mode || !isValidColorsObject(obj.colors)) return null
  const colors: HarpiaPaletteColors = {
    canvas: normalizeHexColor(obj.colors.canvas)!,
    background: normalizeHexColor(obj.colors.background)!,
    sidebar: normalizeHexColor(obj.colors.sidebar)!,
    surface: normalizeHexColor(obj.colors.surface)!,
    elevated: normalizeHexColor(obj.colors.elevated)!,
    foreground: normalizeHexColor(obj.colors.foreground)!,
    mutedForeground: normalizeHexColor(obj.colors.mutedForeground)!,
    accent: normalizeHexColor(obj.colors.accent)!
  }
  const id =
    typeof obj.id === 'string' && obj.id.trim().length > 0
      ? obj.id.trim().slice(0, 64)
      : `custom-${Date.now()}`
  return {
    id,
    name: sanitizeThemeName(obj.name),
    description:
      typeof obj.description === 'string'
        ? obj.description.slice(0, 120)
        : 'Saved custom palette.',
    mode,
    builtIn: false,
    colors
  }
}

function utf8ToBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let binary = ''
  for (const b of bytes) {
    binary += String.fromCharCode(b)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlToUtf8(b64url: string): string {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}

/** Encodes a Harpia palette into a compact 100%-offline share code (`HARPIA-THEME-V1:...`). */
export function encodeThemeShareCode(theme: Pick<HarpiaThemePreset, 'name' | 'mode' | 'colors'>): string {
  const paletteTuple = HARPIA_PALETTE_FIELDS.map(({ key }) => {
    const normalized = normalizeHexColor(theme.colors[key]) ?? '#1D1D20'
    return normalized.slice(1).toLowerCase()
  })
  const payload = {
    v: 1,
    n: sanitizeThemeName(theme.name),
    m: theme.mode === 'light' ? 'l' : 'd',
    c: paletteTuple
  }
  return `${HARPIA_THEME_SHARE_PREFIX}${utf8ToBase64Url(JSON.stringify(payload))}`
}

export type DecodeThemeCodeResult =
  | { ok: true; theme: HarpiaThemePreset }
  | { ok: false; error: string }

const MAX_SHARE_CODE_LENGTH = 1024

/** Strictly validates and decodes a `HARPIA-THEME-V1:...` offline share code. */
export function decodeThemeShareCode(rawCode: string): DecodeThemeCodeResult {
  const trimmed = rawCode.trim()
  if (!trimmed) {
    return { ok: false, error: 'Paste a HARPIA-THEME-V1 code first.' }
  }
  if (trimmed.length > MAX_SHARE_CODE_LENGTH) {
    return { ok: false, error: 'Theme code is too long to be valid.' }
  }
  if (!trimmed.startsWith(HARPIA_THEME_SHARE_PREFIX)) {
    return { ok: false, error: `Invalid code prefix. Expected "${HARPIA_THEME_SHARE_PREFIX}".` }
  }
  const encoded = trimmed.slice(HARPIA_THEME_SHARE_PREFIX.length).trim()
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return { ok: false, error: 'Theme code contains invalid characters.' }
  }
  try {
    const parsed = JSON.parse(base64UrlToUtf8(encoded)) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
      return { ok: false, error: 'Unsupported theme code version.' }
    }
    const mode: HarpiaBaseMode | null =
      parsed.m === 'd' ? 'dark' : parsed.m === 'l' ? 'light' : null
    if (!mode) {
      return { ok: false, error: 'Theme code is missing a valid dark/light base mode.' }
    }
    if (!Array.isArray(parsed.c) || parsed.c.length !== HARPIA_PALETTE_FIELDS.length) {
      return { ok: false, error: 'Theme code must include all 8 HEX palette colors.' }
    }
    const colors = {} as HarpiaPaletteColors
    for (let i = 0; i < HARPIA_PALETTE_FIELDS.length; i++) {
      const val = parsed.c[i]
      if (typeof val !== 'string') {
        return { ok: false, error: `Invalid color value at index ${i + 1}.` }
      }
      const normalized = normalizeHexColor(val)
      if (!normalized) {
        return { ok: false, error: `Color #${i + 1} ("${val}") is not a valid HEX color.` }
      }
      colors[HARPIA_PALETTE_FIELDS[i].key] = normalized
    }
    return {
      ok: true,
      theme: {
        id: `custom-${Date.now().toString(36)}`,
        name: sanitizeThemeName(parsed.n),
        description: 'Imported from offline Harpia theme code.',
        mode,
        builtIn: false,
        colors
      }
    }
  } catch {
    return { ok: false, error: 'Could not decode theme code. Make sure the full code was copied.' }
  }
}

// Local persistence + reactive listener bus
const listeners = new Set<() => void>()

export function readHarpiaThemePreferences(): HarpiaThemePreferences {
  const fallback = createDefaultThemePreferences()
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<HarpiaThemePreferences>
    const savedCustomThemes = Array.isArray(parsed.savedCustomThemes)
      ? parsed.savedCustomThemes
          .map(normalizeThemePreset)
          .filter((item): item is HarpiaThemePreset => item !== null)
      : []
    const customDraft = normalizeThemePreset(parsed.customDraft) ?? fallback.customDraft
    return {
      darkPresetId:
        typeof parsed.darkPresetId === 'string' && parsed.darkPresetId.trim()
          ? parsed.darkPresetId
          : fallback.darkPresetId,
      lightPresetId:
        typeof parsed.lightPresetId === 'string' && parsed.lightPresetId.trim()
          ? parsed.lightPresetId
          : fallback.lightPresetId,
      customModeActive: Boolean(parsed.customModeActive),
      customDraft,
      savedCustomThemes
    }
  } catch {
    return fallback
  }
}

export function writeHarpiaThemePreferences(next: HarpiaThemePreferences): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage quota errors in restricted webviews.
    }
  }
  for (const fn of listeners) {
    fn()
  }
}

export function subscribeHarpiaThemePreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function findPresetById(
  prefs: HarpiaThemePreferences,
  id: string
): HarpiaThemePreset | undefined {
  return (
    ALL_BUILTIN_PRESETS.find((p) => p.id === id) ??
    prefs.savedCustomThemes.find((p) => p.id === id)
  )
}

export function resolveActiveHarpiaPreset(
  prefs: HarpiaThemePreferences,
  effectiveMode: HarpiaBaseMode
): HarpiaThemePreset {
  if (prefs.customModeActive) {
    return prefs.customDraft
  }
  const targetId = effectiveMode === 'dark' ? prefs.darkPresetId : prefs.lightPresetId
  const found = findPresetById(prefs, targetId)
  if (found && found.mode === effectiveMode) {
    return found
  }
  return effectiveMode === 'dark' ? BUILTIN_DARK_PRESETS[0] : BUILTIN_LIGHT_PRESETS[0]
}

const MANAGED_CSS_VARS = [
  '--harpia-canvas',
  '--harpia-rust',
  '--harpia-rust-fill',
  '--harpia-rust-ink',
  '--harpia-rust-soft',
  '--harpia-rust-ring',
  '--background',
  '--editor-surface',
  '--foreground',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--primary',
  '--primary-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--accent',
  '--accent-foreground',
  '--border',
  '--input',
  '--ring',
  '--sidebar',
  '--sidebar-foreground',
  '--sidebar-primary',
  '--sidebar-primary-foreground',
  '--sidebar-accent',
  '--sidebar-accent-foreground',
  '--sidebar-border',
  '--sidebar-ring',
  '--worktree-sidebar',
  '--worktree-sidebar-foreground',
  '--worktree-sidebar-accent',
  '--worktree-sidebar-accent-foreground',
  '--worktree-sidebar-border',
  '--worktree-sidebar-ring',
  '--orca-security-background',
  '--orca-security-foreground',
  '--orca-security-card',
  '--orca-security-card-foreground',
  '--orca-security-popover',
  '--orca-security-popover-foreground',
  '--orca-security-secondary',
  '--orca-security-muted',
  '--orca-security-muted-foreground',
  '--orca-security-ring',
  '--app-canvas'
] as const

export function buildCssTokensForPreset(preset: HarpiaThemePreset): Record<string, string> {
  const { colors, mode } = preset
  const [ar, ag, ab] = hexToRgb(colors.accent)
  const accentFill = deriveAccessibleAccentFill(colors.accent)
  const accentInk = deriveAccessibleAccentInk(colors.accent, colors.surface, mode)
  const accentSoft =
    mode === 'dark' ? `rgb(${ar} ${ag} ${ab} / 0.14)` : `rgb(${ar} ${ag} ${ab} / 0.1)`
  const accentRing =
    mode === 'dark' ? `rgb(${ar} ${ag} ${ab} / 0.42)` : `rgb(${ar} ${ag} ${ab} / 0.35)`
  const borderColor = mode === 'dark' ? 'rgb(255 255 255 / 0.08)' : 'rgb(0 0 0 / 0.09)'
  const inputColor = mode === 'dark' ? 'rgb(255 255 255 / 0.14)' : 'rgb(0 0 0 / 0.14)'
  const accentHoverSurface = mixHex(colors.elevated, colors.foreground, mode === 'dark' ? 0.06 : 0.05)
  const worktreeSidebar = mixHex(colors.sidebar, colors.elevated, 0.35)

  return {
    '--harpia-canvas': colors.canvas,
    '--harpia-rust': colors.accent,
    '--harpia-rust-fill': accentFill,
    '--harpia-rust-ink': accentInk,
    '--harpia-rust-soft': accentSoft,
    '--harpia-rust-ring': accentRing,
    '--background': colors.background,
    '--editor-surface': colors.background,
    '--foreground': colors.foreground,
    '--card': colors.surface,
    '--card-foreground': colors.foreground,
    '--popover': colors.surface,
    '--popover-foreground': colors.foreground,
    '--primary': colors.foreground,
    '--primary-foreground': colors.background,
    '--secondary': colors.elevated,
    '--secondary-foreground': colors.foreground,
    '--muted': colors.elevated,
    '--muted-foreground': colors.mutedForeground,
    '--accent': accentHoverSurface,
    '--accent-foreground': colors.foreground,
    '--border': borderColor,
    '--input': inputColor,
    '--ring': colors.accent,
    '--sidebar': colors.sidebar,
    '--sidebar-foreground': colors.foreground,
    '--sidebar-primary': colors.accent,
    '--sidebar-primary-foreground': '#FFFFFF',
    '--sidebar-accent': colors.elevated,
    '--sidebar-accent-foreground': colors.foreground,
    '--sidebar-border': borderColor,
    '--sidebar-ring': colors.accent,
    '--worktree-sidebar': worktreeSidebar,
    '--worktree-sidebar-foreground': colors.foreground,
    '--worktree-sidebar-accent': accentHoverSurface,
    '--worktree-sidebar-accent-foreground': colors.foreground,
    '--worktree-sidebar-border': borderColor,
    '--worktree-sidebar-ring': colors.accent,
    '--orca-security-background': colors.background,
    '--orca-security-foreground': colors.foreground,
    '--orca-security-card': colors.surface,
    '--orca-security-card-foreground': colors.foreground,
    '--orca-security-popover': colors.surface,
    '--orca-security-popover-foreground': colors.foreground,
    '--orca-security-secondary': colors.elevated,
    '--orca-security-muted': colors.elevated,
    '--orca-security-muted-foreground': colors.mutedForeground,
    '--orca-security-ring': colors.accent,
    '--app-canvas': colors.canvas
  }
}

/** Paints the selected built-in variation or Custom palette onto documentElement. */
export function applyHarpiaPresetToDocument(
  preset: HarpiaThemePreset,
  options: { syncDocumentMode?: boolean; disableTransitions?: boolean } = {}
): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (options.syncDocumentMode) {
    applyDocumentTheme(preset.mode, { disableTransitions: options.disableTransitions ?? true })
  }
  root.setAttribute('data-harpia-preset', preset.id)
  root.style.colorScheme = preset.mode
  const tokens = buildCssTokensForPreset(preset)
  for (const [key, value] of Object.entries(tokens)) {
    root.style.setProperty(key, value)
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(
        'harpia.bootTheme.v1',
        JSON.stringify({
          mode: preset.mode,
          bg: preset.colors.canvas,
          border: tokens['--border'] || (preset.mode === 'dark' ? '#30363f' : '#d4d4d8'),
          fg: preset.colors.foreground,
          muted: preset.colors.mutedForeground,
          accent: preset.colors.accent
        })
      )
    }
  } catch {
    // Storage unavailable (private/sandboxed contexts).
  }
}

export function clearHarpiaPresetFromDocument(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.removeAttribute('data-harpia-preset')
  for (const key of MANAGED_CSS_VARS) {
    root.style.removeProperty(key)
  }
}
