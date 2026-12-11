import {
  isPairedWebClientWindow,
  canUseLinuxTilingWindowMode,
  shouldRenderDesktopWindowChrome
} from '@/app-shell/chrome/desktop-window-chrome'

function detectUserAgent(): string {
  return typeof navigator === 'undefined' ? '' : navigator.userAgent
}

export function isWebRuntimeClient(): boolean {
  const g = globalThis as {
    __HARPIA_RUNTIME_MODE__?: unknown
    __ORCA_WEB_CLIENT__?: boolean
    __TAURI_INTERNALS__?: unknown
  }
  if (g.__HARPIA_RUNTIME_MODE__ === 'desktop') return false
  if (g.__HARPIA_RUNTIME_MODE__ === 'web') return true
  if (g.__ORCA_WEB_CLIENT__ === true) return true
  if (g.__ORCA_WEB_CLIENT__ === false) return false
  if ('__TAURI_INTERNALS__' in g && g.__TAURI_INTERNALS__ !== undefined) return false
  return isPairedWebClientWindow()
}

export interface AppWindowChromeMetrics {
  isMac: boolean
  shortcutPlatform: NodeJS.Platform
  isWebClient: boolean
  hasCustomTitleBar: boolean
  supportsLinuxTilingWindowMode: boolean
  windowControlsWidth: string
  windowControlsHeight: string
  hasMacTrafficLights: boolean
  macTrafficLightsWidth: string
}

export function getAppWindowChrome(options?: {
  userAgent?: string
  isWebClient?: boolean
}): AppWindowChromeMetrics {
  const ua = options?.userAgent ?? detectUserAgent()
  const mac = ua.includes('Mac')
  const windows = !mac && ua.includes('Windows')
  const platform: NodeJS.Platform = mac ? 'darwin' : windows ? 'win32' : 'linux'
  const webClient = options?.isWebClient ?? isWebRuntimeClient()
  // Custom chrome belongs to Windows/Linux desktops; browser tabs need no window controls.
  const windowChrome = {
    platform,
    isWebClient: webClient
  }
  const customTitleBar = shouldRenderDesktopWindowChrome(windowChrome)
  const linuxTiling = canUseLinuxTilingWindowMode(windowChrome)
  // Only macOS desktop windows need left-side traffic-light clearance.
  const macTrafficLights = mac && !webClient
  return {
    isMac: mac,
    shortcutPlatform: platform,
    isWebClient: webClient,
    hasCustomTitleBar: customTitleBar,
    supportsLinuxTilingWindowMode: linuxTiling,
    // Offset surfaces by three 46px controls and their 36px titlebar.
    windowControlsWidth: customTitleBar ? '138px' : '0px',
    windowControlsHeight: customTitleBar ? '36px' : '0px',
    hasMacTrafficLights: macTrafficLights,
    macTrafficLightsWidth: macTrafficLights ? '80px' : '0px'
  }
}

const initialChrome = getAppWindowChrome()

export const isMac = initialChrome.isMac
export const shortcutPlatform: NodeJS.Platform = initialChrome.shortcutPlatform
export const hasCustomTitleBar = initialChrome.hasCustomTitleBar
export const supportsLinuxTilingWindowMode = initialChrome.supportsLinuxTilingWindowMode
export const WINDOW_CONTROLS_WIDTH = initialChrome.windowControlsWidth
export const WINDOW_CONTROLS_HEIGHT = initialChrome.windowControlsHeight
export const hasMacTrafficLights = initialChrome.hasMacTrafficLights
export const MAC_TRAFFIC_LIGHTS_WIDTH = initialChrome.macTrafficLightsWidth
