type WindowWithThirdPartyLicenses = Window & {
  __HARPIA_THIRD_PARTY_LICENSES__?: string
}

export const FALLBACK_THIRD_PARTY_LICENSES_TEXT =
  'See THIRD_PARTY_LICENSES.md in the Harpia Studio repository (https://github.com/Harpia-Studio/harpia).'

let storedThirdPartyLicensesText: string | null = null

function getGlobalLicensesWindow(): WindowWithThirdPartyLicenses | null {
  if (typeof window === 'undefined') {
    return null
  }
  return window as WindowWithThirdPartyLicenses
}

export function setThirdPartyLicensesText(text?: string | null): void {
  const normalized = typeof text === 'string' && text.trim().length > 0 ? text : null
  storedThirdPartyLicensesText = normalized
  const win = getGlobalLicensesWindow()
  if (win) {
    if (normalized) {
      win.__HARPIA_THIRD_PARTY_LICENSES__ = normalized
    } else {
      delete win.__HARPIA_THIRD_PARTY_LICENSES__
    }
  }
}

export function getThirdPartyLicensesText(): string | null {
  if (storedThirdPartyLicensesText) {
    return storedThirdPartyLicensesText
  }
  const winText = getGlobalLicensesWindow()?.__HARPIA_THIRD_PARTY_LICENSES__
  return typeof winText === 'string' && winText.trim().length > 0 ? winText : null
}

export async function loadThirdPartyLicensesText(): Promise<string> {
  const existing = getThirdPartyLicensesText()
  if (existing) {
    return existing
  }
  try {
    const mod = await import('../../../../../../../../THIRD_PARTY_LICENSES.md?raw')
    const raw = typeof mod.default === 'string' ? mod.default : ''
    if (raw.trim().length > 0) {
      setThirdPartyLicensesText(raw)
      return raw
    }
  } catch {
    // Fall back to repository pointer if the raw asset is unavailable in this environment.
  }
  return FALLBACK_THIRD_PARTY_LICENSES_TEXT
}
