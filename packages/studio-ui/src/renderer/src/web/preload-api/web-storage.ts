export const SETTINGS_STORAGE_KEY = 'orca.web.settings.v1'

export const UI_STORAGE_KEY = 'orca.web.ui.v1'

export const SESSION_STORAGE_KEY = 'orca.web.workspaceSession.v1'

export const ONBOARDING_STORAGE_KEY = 'orca.web.onboarding.v1'

export const GITHUB_CACHE_STORAGE_KEY = 'orca.web.githubCache.v1'

export const KEYBINDINGS_STORAGE_KEY = 'orca.web.keybindings.v1'

export const SEARCH_DEFAULTS_STORAGE_KEY = 'orca.web.searchKeybindingSeed.v1'

export const NON_MAC_SEARCH_DEFAULTS_STORAGE_KEY = 'orca.web.nonMacSearchKeybindingSeed.v1'

type NavigatorWithUserAgentData = Navigator & {
  userAgentData?: { platform?: string }
}

export function getBrowserPlatform(): NodeJS.Platform {
  if (typeof navigator === 'undefined') {
    return 'linux'
  }
  const nav = navigator as NavigatorWithUserAgentData
  const candidates = [
    nav.userAgentData?.platform ?? '',
    navigator.platform ?? '',
    navigator.userAgent ?? ''
  ]
  for (const raw of candidates) {
    const value = raw.toLowerCase()
    if (!value) {
      continue
    }
    if (value.includes('darwin') || value.includes('mac')) {
      return 'darwin'
    }
    if (value.includes('windows') || value.startsWith('win') || value.includes('win32') || value.includes('win64')) {
      return 'win32'
    }
    if (value.includes('linux') || value.includes('x11') || value.includes('cros')) {
      return 'linux'
    }
  }
  return 'linux'
}

export function readJson<T>(key: string, fallback: T): T {
  const raw = window.localStorage.getItem(key)
  if (!raw) {
    return cloneJson(fallback)
  }
  try {
    return { ...cloneJson(fallback), ...JSON.parse(raw) } as T
  } catch {
    return cloneJson(fallback)
  }
}

export function writeJson<T>(key: string, value: T): void {
  window.localStorage.setItem(key, JSON.stringify(value))
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function noopUnsubscribe(): void {}
