import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type {
  BrowserApi,
  DetectedBrowserInfo
} from '../../preload/api/browser/browser-api'
import {
  BrowserScreencastOpcode,
  decodeBrowserScreencastControlMessage,
  encodeBrowserScreencastFrame,
  type BrowserScreencastFormat,
  type BrowserScreencastFrameMetadata
} from '../../shared/browser/screencast/browser-screencast-protocol'
import type { BrowserPageSiteDisplay } from '../../shared/browser/site-settings/browser-site-display'
import type {
  BrowserCertificateProceedResult,
  BrowserCookieImportResult,
  BrowserCookieImportSummary,
  BrowserSessionProfile
} from '../../shared/browser/workspaces/browser-workspace-types'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = ['browser'] as const

const RUNTIME_ID = 'harpia-local-runtime'
const BROWSER_PROFILES_SETTINGS_KEY = 'browser.cdp.sessionProfiles.v1'
const BROWSER_SITE_PERMISSIONS_SETTINGS_KEY = 'browser.cdp.sitePermissions.v1'
const BROWSER_IDENTITY_MODE_SETTINGS_KEY = 'browser.cdp.identityMode.v1'

export type BrowserRpcRuntimeClientLike = {
  call: (
    method: string,
    params?: unknown,
    opts?: { force?: boolean }
  ) => Promise<RuntimeRpcResponse<unknown>>
}

export type BrowserScreencastStreamCallbacks = {
  onResponse: (response: RuntimeRpcResponse<unknown>) => void
  onBinary?: (bytes: Uint8Array) => void
  onError?: (error: { code: string; message: string }) => void
  onClose?: () => void
}

function ok<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: `harpia-browser-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: `harpia-browser-err-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: false,
    error: { code, message },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message
  }
  return String(error ?? 'Browser CDP request failed')
}

function classifyBrowserErrorCode(message: string): string {
  const lower = message.toLowerCase()
  if (lower.includes('browser_tab_not_found')) return 'browser_tab_not_found'
  if (lower.includes('browser_no_tab')) return 'browser_no_tab'
  if (lower.includes('browser_eval_error')) return 'browser_eval_error'
  if (lower.includes('no chromium/chrome/edge binary found')) return 'browser_unavailable'
  if (lower.includes('timed out')) return 'browser_timeout'
  if (lower.includes('navigation failed')) return 'browser_navigation_failed'
  return 'browser_cdp_error'
}

function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '')
  if (!clean) {
    return new Uint8Array(0)
  }
  const binary = globalThis.atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function normalizePageParams(raw: Record<string, unknown>): Record<string, unknown> {
  const pageId =
    typeof raw.pageId === 'string' && raw.pageId.trim()
      ? raw.pageId.trim()
      : typeof raw.page === 'string' && raw.page.trim()
        ? raw.page.trim()
        : typeof raw.browserPageId === 'string' && raw.browserPageId.trim()
          ? raw.browserPageId.trim()
          : undefined
  return pageId ? { ...raw, pageId } : { ...raw }
}

export const BROWSER_CDP_RPC_METHOD_MAP: Readonly<Record<string, string>> = {
  'browser.status': 'browser.cdp.status',
  'browser.detectBrowsers': 'browser.cdp.detectBrowsers',
  'browser.tabCreate': 'browser.cdp.tabCreate',
  'browser.tabClose': 'browser.cdp.tabClose',
  'browser.tabShow': 'browser.cdp.tabShow',
  'browser.tabCurrent': 'browser.cdp.tabShow',
  'browser.tabList': 'browser.cdp.listTabs',
  'browser.listTabs': 'browser.cdp.listTabs',
  'browser.goto': 'browser.cdp.goto',
  'browser.reload': 'browser.cdp.reload',
  'browser.stop': 'browser.cdp.stop',
  'browser.back': 'browser.cdp.goBack',
  'browser.goBack': 'browser.cdp.goBack',
  'browser.forward': 'browser.cdp.goForward',
  'browser.goForward': 'browser.cdp.goForward',
  'browser.eval': 'browser.cdp.eval',
  'browser.mouseMove': 'browser.cdp.mouseMove',
  'browser.mouseDown': 'browser.cdp.mouseDown',
  'browser.mouseUp': 'browser.cdp.mouseUp',
  'browser.mouseWheel': 'browser.cdp.mouseWheel',
  'browser.keypress': 'browser.cdp.keypress',
  'browser.keyboardInsertText': 'browser.cdp.keyboardInsertText',
  'browser.zoom': 'browser.cdp.zoom',
  'browser.resize': 'browser.cdp.resize',
  'browser.viewport': 'browser.cdp.resize',
  'browser.siteDisplay': 'browser.cdp.siteDisplay',
  'browser.setSiteColorScheme': 'browser.cdp.setSiteColorScheme',
  'browser.findInPage': 'browser.cdp.findInPage',
  'browser.stopFindInPage': 'browser.cdp.stopFindInPage',
  'browser.screencast': 'browser.cdp.screencastStart',
  'browser.screencast.start': 'browser.cdp.screencastStart',
  'browser.screencast.stop': 'browser.cdp.screencastStop',
  'browser.screencastStop': 'browser.cdp.screencastStop',
  'browser.screencast.ack': 'browser.cdp.screencastAck',
  'browser.screencast.reclaimForDesktop': 'browser.cdp.screencastStop',
  'browser.screenshot': 'browser.cdp.captureScreenshot',
  'browser.captureScreenshot': 'browser.cdp.captureScreenshot',
  'browser.pdf': 'browser.cdp.printPdf',
  'browser.printPdf': 'browser.cdp.printPdf',
  'browser.readPrintPdf': 'browser.cdp.readPrintPdf',
  'browser.releasePrintPdf': 'browser.cdp.releasePrintPdf',
  'browser.saveImage': 'browser.cdp.saveImage',
  'browser.readImage': 'browser.cdp.readImage',
  'browser.dropFiles': 'browser.cdp.dropFiles',
  'browser.grabAtPoint': 'browser.cdp.grabAtPoint',
  'browser.annotateElement': 'browser.cdp.grabAtPoint',
  'browser.cookieGet': 'browser.cdp.getCookies',
  'browser.getCookies': 'browser.cdp.getCookies',
  'browser.cookieSet': 'browser.cdp.setCookies',
  'browser.setCookies': 'browser.cdp.setCookies',
  'browser.cookieImport': 'browser.cdp.importCookies',
  'browser.importCookies': 'browser.cdp.importCookies',
  'browser.cookieClear': 'browser.cdp.clearCookies',
  'browser.clearCookies': 'browser.cdp.clearCookies',
  'browser.certificate.proceed': 'browser.cdp.certificateProceed',
  'browser.addWordToDictionary': 'browser.cdp.addWordToDictionary',
  'browser.replaceMisspelling': 'browser.cdp.replaceMisspelling'
}

function resolveBrowserCdpRustMethod(method: string): string | null {
  switch (method) {
    case 'browser.status': return 'browser.cdp.status'
    case 'browser.detectBrowsers': return 'browser.cdp.detectBrowsers'
    case 'browser.tabCreate': return 'browser.cdp.tabCreate'
    case 'browser.tabClose': return 'browser.cdp.tabClose'
    case 'browser.tabShow':
    case 'browser.tabCurrent': return 'browser.cdp.tabShow'
    case 'browser.tabList':
    case 'browser.listTabs': return 'browser.cdp.listTabs'
    case 'browser.goto': return 'browser.cdp.goto'
    case 'browser.reload': return 'browser.cdp.reload'
    case 'browser.stop': return 'browser.cdp.stop'
    case 'browser.back':
    case 'browser.goBack': return 'browser.cdp.goBack'
    case 'browser.forward':
    case 'browser.goForward': return 'browser.cdp.goForward'
    case 'browser.eval': return 'browser.cdp.eval'
    case 'browser.mouseMove': return 'browser.cdp.mouseMove'
    case 'browser.mouseDown': return 'browser.cdp.mouseDown'
    case 'browser.mouseUp': return 'browser.cdp.mouseUp'
    case 'browser.mouseWheel': return 'browser.cdp.mouseWheel'
    case 'browser.keypress': return 'browser.cdp.keypress'
    case 'browser.keyboardInsertText': return 'browser.cdp.keyboardInsertText'
    case 'browser.zoom': return 'browser.cdp.zoom'
    case 'browser.resize':
    case 'browser.viewport': return 'browser.cdp.resize'
    case 'browser.siteDisplay': return 'browser.cdp.siteDisplay'
    case 'browser.setSiteColorScheme': return 'browser.cdp.setSiteColorScheme'
    case 'browser.findInPage': return 'browser.cdp.findInPage'
    case 'browser.stopFindInPage': return 'browser.cdp.stopFindInPage'
    case 'browser.screencast':
    case 'browser.screencast.start': return 'browser.cdp.screencastStart'
    case 'browser.screencast.stop':
    case 'browser.screencastStop':
    case 'browser.screencast.reclaimForDesktop': return 'browser.cdp.screencastStop'
    case 'browser.screencast.ack': return 'browser.cdp.screencastAck'
    case 'browser.screenshot':
    case 'browser.captureScreenshot': return 'browser.cdp.captureScreenshot'
    case 'browser.pdf':
    case 'browser.printPdf': return 'browser.cdp.printPdf'
    case 'browser.readPrintPdf': return 'browser.cdp.readPrintPdf'
    case 'browser.releasePrintPdf': return 'browser.cdp.releasePrintPdf'
    case 'browser.saveImage': return 'browser.cdp.saveImage'
    case 'browser.readImage': return 'browser.cdp.readImage'
    case 'browser.dropFiles': return 'browser.cdp.dropFiles'
    case 'browser.grabAtPoint':
    case 'browser.annotateElement': return 'browser.cdp.grabAtPoint'
    case 'browser.cookieGet':
    case 'browser.getCookies': return 'browser.cdp.getCookies'
    case 'browser.cookieSet':
    case 'browser.setCookies': return 'browser.cdp.setCookies'
    case 'browser.cookieImport':
    case 'browser.importCookies': return 'browser.cdp.importCookies'
    case 'browser.cookieClear':
    case 'browser.clearCookies': return 'browser.cdp.clearCookies'
    case 'browser.certificate.proceed': return 'browser.cdp.certificateProceed'
    case 'browser.addWordToDictionary': return 'browser.cdp.addWordToDictionary'
    case 'browser.replaceMisspelling': return 'browser.cdp.replaceMisspelling'
    default: return null
  }
}

export async function handleBrowserCdpRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  if (!method.startsWith('browser.')) {
    return null
  }

  const raw = asRecord(params)
  const normalized = normalizePageParams(raw)

  if (method === 'browser.clientHost.requestResult') {
    return ok({ ok: true, acknowledged: true })
  }
  if (method === 'browser.clientPage.initializationAction') {
    return ok({ ok: true, action: 'continue' })
  }
  if (method === 'browser.releaseDownloadCopy') {
    return ok({ ok: true, released: true })
  }
  if (method === 'browser.grab.watch') {
    if (typeof normalized.x === 'number' && typeof normalized.y === 'number') {
      try {
        const result = await transport.call<unknown>('browser.cdp.grabAtPoint', normalized)
        return ok(result)
      } catch (error) {
        const msg = errorMessage(error)
        return err(classifyBrowserErrorCode(msg), msg)
      }
    }
    return ok({ ok: true, watching: true })
  }
  if (method === 'browser.screencast.reclaimForDesktop') {
    try {
      if (normalized.pageId || normalized.subscriptionId) {
        await transport.call<unknown>('browser.cdp.screencastStop', normalized)
      }
      return ok({ ok: true, reclaimed: true })
    } catch (error) {
      const msg = errorMessage(error)
      return err(classifyBrowserErrorCode(msg), msg)
    }
  }

  const rustMethod = resolveBrowserCdpRustMethod(method)
  if (!rustMethod) {
    return null
  }

  try {
    const result = await transport.call<unknown>(rustMethod, normalized)
    return ok(result)
  } catch (error) {
    const msg = errorMessage(error)
    return err(classifyBrowserErrorCode(msg), msg)
  }
}

/**
 * Streams live CDP screencast frames over the Harpia transport using the standard binary
 * `BrowserScreencastFrame` envelope so `RemoteBrowserPagePane` renders real interactive pages.
 */
export async function subscribeBrowserScreencast(
  params: unknown,
  callbacks: BrowserScreencastStreamCallbacks,
  transport: HarpiaTransport
): Promise<{
  unsubscribe: () => void
  sendBinary: (bytes: Uint8Array) => void
  trySendBinary: (bytes: Uint8Array) => Promise<boolean>
}> {
  const raw = normalizePageParams(asRecord(params))
  const requestedFormat: BrowserScreencastFormat = raw.format === 'png' ? 'png' : 'jpeg'
  const quality = typeof raw.quality === 'number' && Number.isFinite(raw.quality) ? raw.quality : 70
  const minIntervalMs =
    typeof raw.minFrameIntervalMs === 'number' && Number.isFinite(raw.minFrameIntervalMs)
      ? Math.max(33, Math.min(500, Math.round(raw.minFrameIntervalMs)))
      : 80

  let pageId = typeof raw.pageId === 'string' ? raw.pageId : ''
  if (!pageId) {
    const created = await transport.call<Record<string, unknown>>('browser.cdp.tabCreate', {
      url: typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : 'about:blank',
      ...(typeof raw.viewportWidth === 'number' ? { viewportWidth: raw.viewportWidth } : {}),
      ...(typeof raw.viewportHeight === 'number' ? { viewportHeight: raw.viewportHeight } : {}),
      ...(typeof raw.deviceScaleFactor === 'number'
        ? { deviceScaleFactor: raw.deviceScaleFactor }
        : {}),
      ...(typeof raw.mobile === 'boolean' ? { mobile: raw.mobile } : {})
    })
    pageId = String(created.browserPageId ?? '')
  }

  const started = await transport.call<Record<string, unknown>>('browser.cdp.screencastStart', {
    ...raw,
    pageId,
    format: requestedFormat,
    quality
  })

  const subscriptionId = String(started.subscriptionId ?? `sc-${Date.now()}`)
  const tab = asRecord(started.tab)
  const format: BrowserScreencastFormat = started.format === 'png' ? 'png' : requestedFormat

  let disposed = false
  let seq = 0
  let inFlightFrame = false
  let pendingAckSeq = 0
  let ackedSeq = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  callbacks.onResponse(
    ok({
      type: 'ready',
      subscriptionId,
      browserPageId: pageId,
      format,
      tab: {
        browserPageId: pageId,
        index: Number(tab.index ?? 0),
        url: String(tab.url ?? 'about:blank'),
        title: String(tab.title ?? ''),
        active: true,
        canGoBack: Boolean(tab.canGoBack),
        canGoForward: Boolean(tab.canGoForward),
        loaded: true,
        loadError: null,
        certificateFailure: null
      },
      frameAck: true,
      binaryControl: true,
      contextMenus: true
    })
  )

  const emitFrame = (capture: Record<string, unknown>): void => {
    if (disposed || !callbacks.onBinary) {
      return
    }
    const b64 = typeof capture.data === 'string' ? capture.data : ''
    if (!b64) {
      return
    }
    const imageBytes = decodeBase64ToUint8Array(b64)
    if (imageBytes.byteLength === 0) {
      return
    }
    seq += 1
    pendingAckSeq = seq
    const rawMeta = asRecord(capture.metadata)
    const metadata: BrowserScreencastFrameMetadata = {
      offsetTop: typeof rawMeta.offsetTop === 'number' ? rawMeta.offsetTop : 0,
      pageScaleFactor:
        typeof capture.pageScaleFactor === 'number'
          ? capture.pageScaleFactor
          : typeof rawMeta.pageScaleFactor === 'number'
            ? rawMeta.pageScaleFactor
            : 1,
      deviceWidth:
        typeof capture.deviceWidth === 'number'
          ? capture.deviceWidth
          : typeof rawMeta.deviceWidth === 'number'
            ? rawMeta.deviceWidth
            : 1280,
      deviceHeight:
        typeof capture.deviceHeight === 'number'
          ? capture.deviceHeight
          : typeof rawMeta.deviceHeight === 'number'
            ? rawMeta.deviceHeight
            : 800,
      scrollOffsetX: typeof rawMeta.scrollOffsetX === 'number' ? rawMeta.scrollOffsetX : 0,
      scrollOffsetY: typeof rawMeta.scrollOffsetY === 'number' ? rawMeta.scrollOffsetY : 0,
      zoomFactor: typeof capture.zoomFactor === 'number' ? capture.zoomFactor : 1,
      timestamp: typeof capture.timestamp === 'number' ? capture.timestamp : Date.now()
    }
    const frameFormat: BrowserScreencastFormat = capture.format === 'png' ? 'png' : format
    const encoded = encodeBrowserScreencastFrame({
      opcode: BrowserScreencastOpcode.Frame,
      seq,
      format: frameFormat,
      metadata,
      image: imageBytes
    })
    callbacks.onBinary(encoded)
  }

  const scheduleNextFrame = (delayMs: number): void => {
    if (disposed) {
      return
    }
    if (timer !== null) {
      clearTimeout(timer)
    }
    timer = setTimeout(() => {
      timer = null
      void pumpFrame()
    }, delayMs)
  }

  const pumpFrame = async (): Promise<void> => {
    if (disposed || inFlightFrame) {
      return
    }
    // Keep at most 2 unacked frames in flight to respect viewer backpressure.
    if (pendingAckSeq - ackedSeq >= 2) {
      scheduleNextFrame(minIntervalMs)
      return
    }
    inFlightFrame = true
    try {
      const capture = await transport.call<Record<string, unknown>>(
        'browser.cdp.captureScreenshot',
        {
          pageId,
          format,
          quality,
          preferScreencast: true
        }
      )
      emitFrame(capture)
      scheduleNextFrame(minIntervalMs)
    } catch (error) {
      if (disposed) {
        return
      }
      const msg = errorMessage(error)
      const code = classifyBrowserErrorCode(msg)
      if (code === 'browser_tab_not_found') {
        callbacks.onError?.({ code, message: msg })
        disposed = true
        return
      }
      scheduleNextFrame(Math.max(250, minIntervalMs * 2))
    } finally {
      inFlightFrame = false
    }
  }

  // Subscribe to push screencast events if the transport emits them, and start paced capture.
  const unsubPush =
    transport.subscribe?.('browser.screencast.frame', (evt) => {
      const rec = asRecord(evt.payload)
      if (rec.browserPageId === pageId || rec.pageId === pageId) {
        emitFrame(rec)
      }
    }) ?? (() => {})

  void pumpFrame()

  const handleControlBytes = async (bytes: Uint8Array): Promise<boolean> => {
    if (disposed) {
      return false
    }
    const msg = decodeBrowserScreencastControlMessage(bytes)
    if (!msg) {
      return false
    }
    if (msg.opcode === BrowserScreencastOpcode.Ack) {
      ackedSeq = Math.max(ackedSeq, msg.seq)
      void transport
        .call('browser.cdp.screencastAck', {
          pageId,
          subscriptionId,
          seq: msg.seq
        })
        .catch(() => {})
      if (!inFlightFrame) {
        scheduleNextFrame(16)
      }
      return true
    }
    if (msg.opcode === BrowserScreencastOpcode.UpdateViewport) {
      try {
        const resized = await transport.call<Record<string, unknown>>('browser.cdp.resize', {
          pageId,
          width: msg.viewportWidth ?? 1280,
          height: msg.viewportHeight ?? 800,
          deviceScaleFactor: msg.deviceScaleFactor ?? 1,
          mobile: msg.mobile === true
        })
        callbacks.onResponse(
          ok({
            type: 'viewportUpdated',
            requestId: msg.requestId,
            viewportWidth: Number(resized.width ?? msg.viewportWidth ?? 1280),
            viewportHeight: Number(resized.height ?? msg.viewportHeight ?? 800)
          })
        )
        if (!inFlightFrame) {
          scheduleNextFrame(16)
        }
        return true
      } catch (error) {
        callbacks.onResponse(
          ok({
            type: 'viewportUpdateFailed',
            requestId: msg.requestId,
            message: errorMessage(error)
          })
        )
        return false
      }
    }
    return false
  }

  return {
    unsubscribe: () => {
      if (disposed) {
        return
      }
      disposed = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      unsubPush()
      void transport
        .call('browser.cdp.screencastStop', { pageId, subscriptionId })
        .catch(() => {})
      callbacks.onClose?.()
    },
    sendBinary: (bytes: Uint8Array) => {
      void handleControlBytes(bytes)
    },
    trySendBinary: (bytes: Uint8Array) => handleControlBytes(bytes)
  }
}

// ---------------------------------------------------------------------------
// Desktop `window.api.browser` backed by Rust CDP
// ---------------------------------------------------------------------------

function noopUnsubscribe(): void {
  // No active listener to remove.
}

async function readSettingJson<T>(
  transport: HarpiaTransport,
  key: string,
  fallback: T
): Promise<T> {
  try {
    const raw = await transport.call<{ entries?: Record<string, unknown> } | unknown>('settings.get', {
      keys: [key]
    })
    if (raw === null || raw === undefined) {
      return fallback
    }
    const entries =
      typeof raw === 'object' && raw !== null && 'entries' in raw
        ? (raw as { entries?: Record<string, unknown> }).entries
        : undefined
    const value = entries ? entries[key] : raw
    if (value === null || value === undefined) {
      return fallback
    }
    if (typeof value === 'string') {
      return JSON.parse(value) as T
    }
    return value as T
  } catch {
    return fallback
  }
}

async function writeSettingJson(
  transport: HarpiaTransport,
  key: string,
  value: unknown
): Promise<void> {
  try {
    await transport.call('settings.set', { key, value: JSON.stringify(value) })
  } catch {
    // Best-effort persistence when settings store is unavailable.
  }
}

function toCookieImportResult(
  profileId: string,
  raw: Record<string, unknown>
): BrowserCookieImportResult {
  if (!raw.ok) {
    return {
      ok: false,
      reason: typeof raw.error === 'string' && raw.error ? raw.error : 'Cookie import failed.'
    }
  }
  const sum = asRecord(raw.summary)
  const importedCookies = Number(sum.importedCookies ?? sum.importedCount ?? raw.imported ?? 0)
  const skippedCookies = Number(sum.skippedCookies ?? sum.skippedCount ?? raw.skipped ?? 0)
  const summary: BrowserCookieImportSummary = {
    totalCookies: Number(sum.totalCookies ?? importedCookies + skippedCookies),
    importedCookies,
    skippedCookies,
    domains: Array.isArray(sum.domains) ? sum.domains.map(String) : []
  }
  return {
    ok: true,
    profileId,
    summary
  }
}

function mapDetectedBrowsers(raw: unknown): DetectedBrowserInfo[] {
  const rec = asRecord(raw)
  const list = Array.isArray(rec.browsers) ? rec.browsers : []
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const familyRaw = String(item.family ?? 'chromium')
      const family = (
        familyRaw === 'chrome' ||
        familyRaw === 'brave' ||
        familyRaw === 'edge' ||
        familyRaw === 'chromium'
          ? familyRaw
          : 'chromium'
      ) as DetectedBrowserInfo['family']
      const rawProfiles = Array.isArray(item.profiles) ? item.profiles : []
      const profiles =
        rawProfiles.length > 0
          ? rawProfiles.map((p) => {
              const pr = asRecord(p)
              return {
                name: String(pr.name ?? 'Default'),
                directory: String(pr.directory ?? 'Default')
              }
            })
          : [{ name: 'Default', directory: 'Default' }]
      return {
        family,
        label: String(item.label ?? family),
        profiles,
        selectedProfile: String(item.selectedProfile ?? profiles[0]?.directory ?? 'Default')
      }
    })
}

export function createDesktopBrowserApi(
  transport: HarpiaTransport,
  runtimeClient?: BrowserRpcRuntimeClientLike
): PreloadApi['browser'] {
  const profileListeners = new Set<() => void>()
  const registeredPages = new Set<string>()
  const grabModes = new Map<string, boolean>()

  const notifyProfilesChanged = (): void => {
    for (const listener of profileListeners) {
      try {
        listener()
      } catch {
        // Ignore subscriber error.
      }
    }
  }

  const callCdp = async <T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> => {
    if (runtimeClient && !method.startsWith('browser.cdp.')) {
      const resp = await runtimeClient.call(method, params)
      if (resp.ok) {
        return resp.result as T
      }
      throw new Error(resp.error.message)
    }
    return transport.call<T>(method, params)
  }

  const api: Partial<BrowserApi> = {
    readClientHostId: () => 'harpia-desktop-cdp',
    preparePageAttach: async ({ browserPageId, partition, url }) => {
      const result = await callCdp<Record<string, unknown>>('browser.cdp.tabCreate', {
        pageId: browserPageId,
        profile: partition || 'default',
        url: url || 'about:blank'
      })
      registeredPages.add(browserPageId)
      return String(result.browserPageId ?? browserPageId)
    },
    getGuestMetadata: async ({ browserPageId }) => {
      try {
        const shown = await callCdp<Record<string, unknown>>('browser.cdp.tabShow', {
          pageId: browserPageId
        })
        const tab = asRecord(shown.tab)
        return {
          browserPageId,
          url: String(tab.url ?? 'about:blank'),
          title: String(tab.title ?? ''),
          canGoBack: Boolean(tab.canGoBack),
          canGoForward: Boolean(tab.canGoForward)
        } as unknown as Awaited<ReturnType<BrowserApi['getGuestMetadata']>>
      } catch {
        return null
      }
    },
    onGuestMetadata: () => noopUnsubscribe,
    registerGuest: async ({ browserPageId }) => {
      registeredPages.add(browserPageId)
      return true
    },
    isGuestRegistered: async ({ browserPageId }) => registeredPages.has(browserPageId),
    repairGuestRegistration: async ({ browserPageId }) => {
      registeredPages.add(browserPageId)
      return true
    },
    unregisterGuest: async ({ browserPageId }) => {
      registeredPages.delete(browserPageId)
      await callCdp('browser.cdp.tabClose', { pageId: browserPageId }).catch(() => {})
    },
    reportGuestVisibility: () => {},
    onGuestIdleDiscardDue: () => noopUnsubscribe,
    refuseGuestIdleDiscard: () => {},
    reserveGuestDiscard: async () => false,
    wakeClientPage: async ({ browserPageId }) => {
      try {
        await callCdp('browser.cdp.tabShow', { pageId: browserPageId })
        return true
      } catch {
        return false
      }
    },
    acknowledgeGuestRemoval: async ({ browserPageId }) => {
      registeredPages.delete(browserPageId)
      return true
    },
    getGuestDiscardProtection: async () => null,
    onGuestDiscardProtectionChanged: () => noopUnsubscribe,
    onLoadStall: () => noopUnsubscribe,
    onPagePromptRequest: () => noopUnsubscribe,
    onPagePromptClosed: () => noopUnsubscribe,
    respondPagePrompt: async () =>
      ({ ok: true }) as unknown as Awaited<ReturnType<BrowserApi['respondPagePrompt']>>,
    openStreamedExternalAppLink: async (url) => {
      try {
        const internals = (
          window as unknown as {
            __TAURI_INTERNALS__?: {
              invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>
            }
          }
        ).__TAURI_INTERNALS__
        if (internals?.invoke) {
          const res = (await internals.invoke('harpia_open_url', { url })) as {
            ok?: boolean
          } | null
          return res?.ok !== false
        }
        window.open?.(url, '_blank', 'noopener,noreferrer')
        return true
      } catch {
        return false
      }
    },
    openDevTools: async ({ browserPageId, inspectAt }) => {
      if (inspectAt) {
        await callCdp('browser.cdp.grabAtPoint', {
          pageId: browserPageId,
          x: inspectAt.x,
          y: inspectAt.y
        }).catch(() => {})
      }
      return true
    },
    closeDevTools: async () => {},
    setDevToolsDockBounds: async () => null,
    onDevToolsDockChanged: () => noopUnsubscribe,
    addWordToDictionary: async ({ browserPageId, word }) => {
      const res = await callCdp<Record<string, unknown>>('browser.cdp.addWordToDictionary', {
        pageId: browserPageId,
        word
      })
      return Boolean(res.ok)
    },
    copyImageAt: async ({ browserPageId, point }) => {
      try {
        const grabbed = await callCdp<Record<string, unknown>>('browser.cdp.grabAtPoint', {
          pageId: browserPageId,
          x: point.x,
          y: point.y
        })
        const attrs = asRecord(grabbed.attributes)
        const src = typeof attrs.src === 'string' ? attrs.src : ''
        if (!src) return false
        await callCdp('browser.cdp.readImage', { pageId: browserPageId, url: src, offset: 0 })
        return true
      } catch {
        return false
      }
    },
    insertDictationText: async ({ browserPageId, text }) => {
      try {
        const res = await callCdp<Record<string, unknown>>('browser.cdp.keyboardInsertText', {
          pageId: browserPageId,
          text
        })
        return Boolean(res.ok)
      } catch {
        return false
      }
    },
    setViewportOverride: async ({ browserPageId, override }) => {
      if (!override) {
        return true
      }
      try {
        const res = await callCdp<Record<string, unknown>>('browser.cdp.resize', {
          pageId: browserPageId,
          width: override.width,
          height: override.height,
          deviceScaleFactor: override.deviceScaleFactor ?? 1,
          mobile: Boolean(override.mobile)
        })
        return Boolean(res.ok)
      } catch {
        return false
      }
    },
    getPageSiteDisplay: async ({ browserPageId }) => {
      try {
        return await callCdp<BrowserPageSiteDisplay>('browser.cdp.siteDisplay', {
          pageId: browserPageId
        })
      } catch {
        return null
      }
    },
    zoomPage: async ({ browserPageId, direction }) => {
      try {
        return await callCdp<BrowserPageSiteDisplay>('browser.cdp.zoom', {
          pageId: browserPageId,
          direction
        })
      } catch {
        return null
      }
    },
    setPageSiteColorScheme: async ({ browserPageId, colorScheme }) => {
      try {
        return await callCdp<BrowserPageSiteDisplay>('browser.cdp.setSiteColorScheme', {
          pageId: browserPageId,
          colorScheme
        })
      } catch {
        return null
      }
    },
    reportViewportScrollState: () => {},
    setAnnotationViewportBridge: async () => true,
    publishClientPageMetadata: async () => ({ status: 'published' as const, accepted: true }),
    onGuestLoadFailed: () => noopUnsubscribe,
    onCertificateFailureChanged: () => noopUnsubscribe,
    proceedCertificate: async ({ browserPageId }): Promise<BrowserCertificateProceedResult> => {
      try {
        await callCdp('browser.cdp.certificateProceed', { pageId: browserPageId })
        return { ok: true }
      } catch {
        return { ok: false, reason: 'missing' }
      }
    },
    onPermissionDenied: () => noopUnsubscribe,
    onPopup: () => noopUnsubscribe,
    onDownloadRequested: () => noopUnsubscribe,
    onDownloadProgress: () => noopUnsubscribe,
    onDownloadFinished: () => noopUnsubscribe,
    onContextMenuRequested: () => noopUnsubscribe,
    onContextMenuDismissed: () => noopUnsubscribe,
    onTargetUrlChanged: () => noopUnsubscribe,
    onNavigationUpdate: () => noopUnsubscribe,
    onActivateView: () => noopUnsubscribe,
    onCapturePaintHold: () => noopUnsubscribe,
    onPaneFocus: () => noopUnsubscribe,
    onOpenLinkInOrcaTab: () => noopUnsubscribe,
    cancelDownload: async () => false,
    copyServerDownload: async () =>
      ({
        status: 'failed',
        error: 'Download stream not active for local CDP session'
      }) as unknown as Awaited<ReturnType<BrowserApi['copyServerDownload']>>,
    cancelServerDownloadCopy: async () => false,
    onGuestEscape: () => noopUnsubscribe,

    // Grab / Element Inspection via real CDP DOM.getNodeForLocation + Page.captureScreenshot
    setGrabMode: async (args) => {
      const pageId = String(asRecord(args).browserPageId ?? '')
      const enabled = Boolean(asRecord(args).enabled ?? true)
      if (pageId) {
        grabModes.set(pageId, enabled)
      }
      return { ok: true } as Awaited<ReturnType<BrowserApi['setGrabMode']>>
    },
    awaitGrabSelection: async (args) => {
      const rec = asRecord(args)
      const pageId = String(rec.browserPageId ?? '')
      const x = typeof rec.x === 'number' ? rec.x : 0
      const y = typeof rec.y === 'number' ? rec.y : 0
      try {
        const grabbed = await callCdp<Record<string, unknown>>('browser.cdp.grabAtPoint', {
          pageId,
          x,
          y
        })
        return {
          ok: true,
          element: grabbed
        } as unknown as Awaited<ReturnType<BrowserApi['awaitGrabSelection']>>
      } catch (error) {
        return {
          ok: false,
          error: errorMessage(error)
        } as unknown as Awaited<ReturnType<BrowserApi['awaitGrabSelection']>>
      }
    },
    cancelGrab: async (args) => {
      const pageId = String(asRecord(args).browserPageId ?? '')
      if (pageId) {
        grabModes.delete(pageId)
      }
      return true
    },
    setGrabLabelAvoidArea: async () => true,
    grabPickedElementPresent: async () => null,
    captureSelectionScreenshot: async (args) => {
      const rec = asRecord(args)
      const pageId = String(rec.browserPageId ?? '')
      const rect = asRecord(rec.rect ?? rec.clip)
      try {
        const shot = await callCdp<Record<string, unknown>>('browser.cdp.captureScreenshot', {
          pageId,
          format: 'png',
          ...(typeof rect.width === 'number' && typeof rect.height === 'number'
            ? {
                clip: {
                  x: Number(rect.x ?? 0),
                  y: Number(rect.y ?? 0),
                  width: rect.width,
                  height: rect.height,
                  scale: 1
                }
              }
            : {})
        })
        const data = String(shot.data ?? '')
        return {
          ok: true,
          dataUrl: data ? `data:image/png;base64,${data}` : '',
          data
        } as unknown as Awaited<ReturnType<BrowserApi['captureSelectionScreenshot']>>
      } catch (error) {
        return {
          ok: false,
          error: errorMessage(error)
        } as unknown as Awaited<ReturnType<BrowserApi['captureSelectionScreenshot']>>
      }
    },
    extractHoverPayload: async (args) => {
      const rec = asRecord(args)
      const pageId = String(rec.browserPageId ?? '')
      const x = typeof rec.x === 'number' ? rec.x : 0
      const y = typeof rec.y === 'number' ? rec.y : 0
      try {
        const grabbed = await callCdp<Record<string, unknown>>('browser.cdp.grabAtPoint', {
          pageId,
          x,
          y
        })
        return {
          ok: true,
          payload: grabbed
        } as unknown as Awaited<ReturnType<BrowserApi['extractHoverPayload']>>
      } catch (error) {
        return {
          ok: false,
          error: errorMessage(error)
        } as unknown as Awaited<ReturnType<BrowserApi['extractHoverPayload']>>
      }
    },
    navigateGrabSelection: async () =>
      ({ ok: false, reason: 'No active parent/child grab selection' }) as Awaited<
        ReturnType<NonNullable<BrowserApi['navigateGrabSelection']>>
      >,
    captureCleanPage: async (args) => {
      const rec = asRecord(args)
      const pageId = String(rec.browserPageId ?? '')
      try {
        const shot = await callCdp<Record<string, unknown>>('browser.cdp.captureScreenshot', {
          pageId,
          format: 'png'
        })
        const data = String(shot.data ?? '')
        if (!data) return null
        return {
          dataUrl: `data:image/png;base64,${data}`,
          width: Number(shot.deviceWidth ?? 1280),
          height: Number(shot.deviceHeight ?? 800)
        } as unknown as Awaited<ReturnType<BrowserApi['captureCleanPage']>>
      } catch {
        return null
      }
    },
    onGrabModeToggle: () => noopUnsubscribe,
    onGrabPolicyRetired: () => noopUnsubscribe,
    onGrabActionShortcut: () => noopUnsubscribe,

    // Session Profiles & Cookies via Rust CDP + Settings
    sessionListProfiles: async () =>
      readSettingJson<BrowserSessionProfile[]>(transport, BROWSER_PROFILES_SETTINGS_KEY, []),
    onSessionProfilesChanged: (callback) => {
      profileListeners.add(callback)
      return () => {
        profileListeners.delete(callback)
      }
    },
    prepareSshWorkspacePartition: async ({ targetId, browserProfileId }) => ({
      partition: `cdp-${browserProfileId || targetId || 'default'}`
    }),
    sessionCreateProfile: async ({ scope, label }) => {
      const existing = await readSettingJson<BrowserSessionProfile[]>(
        transport,
        BROWSER_PROFILES_SETTINGS_KEY,
        []
      )
      const id = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const profile = {
        id,
        label: label.trim() || 'Default',
        scope,
        partition: `cdp-${id}`,
        createdAt: Date.now()
      } as unknown as BrowserSessionProfile
      await writeSettingJson(transport, BROWSER_PROFILES_SETTINGS_KEY, [...existing, profile])
      notifyProfilesChanged()
      return profile
    },
    sessionEnsureManagedProfile: async ({ owner, label }) => {
      const existing = await readSettingJson<BrowserSessionProfile[]>(
        transport,
        BROWSER_PROFILES_SETTINGS_KEY,
        []
      )
      const ownerId = `managed-${String(asRecord(owner).id ?? label)}`
      const found = existing.find((p) => p.id === ownerId)
      if (found) {
        return found
      }
      const profile = {
        id: ownerId,
        label: label.trim() || 'Managed',
        scope: 'workspace',
        partition: `cdp-${ownerId}`,
        createdAt: Date.now()
      } as unknown as BrowserSessionProfile
      await writeSettingJson(transport, BROWSER_PROFILES_SETTINGS_KEY, [...existing, profile])
      notifyProfilesChanged()
      return profile
    },
    identityGet: async () =>
      readSettingJson(transport, BROWSER_IDENTITY_MODE_SETTINGS_KEY, null),
    identitySet: async (mode) => {
      const result = { ok: true, mode }
      await writeSettingJson(transport, BROWSER_IDENTITY_MODE_SETTINGS_KEY, result)
      return result as unknown as Awaited<ReturnType<BrowserApi['identitySet']>>
    },
    sessionDeleteProfile: async ({ profileId }) => {
      const existing = await readSettingJson<BrowserSessionProfile[]>(
        transport,
        BROWSER_PROFILES_SETTINGS_KEY,
        []
      )
      const next = existing.filter((p) => p.id !== profileId)
      if (next.length === existing.length) {
        return false
      }
      await writeSettingJson(transport, BROWSER_PROFILES_SETTINGS_KEY, next)
      notifyProfilesChanged()
      return true
    },
    sessionImportCookies: async (args): Promise<BrowserCookieImportResult> => {
      try {
        const res = await callCdp<Record<string, unknown>>(
          'browser.cdp.importCookies',
          asRecord(args)
        )
        return toCookieImportResult(args.profileId, res)
      } catch (error) {
        return {
          ok: false,
          reason: errorMessage(error)
        }
      }
    },
    sessionImportCookiesForClientHost: async (args) => {
      try {
        const res = await callCdp<Record<string, unknown>>(
          'browser.cdp.importCookies',
          asRecord(args)
        )
        return toCookieImportResult(args.profileId, res)
      } catch (error) {
        return {
          ok: false,
          reason: errorMessage(error)
        }
      }
    },
    sessionResolvePartition: async ({ profileId }) => `cdp-${profileId || 'default'}`,
    sessionDetectBrowsers: async () => {
      try {
        const raw = await callCdp('browser.cdp.detectBrowsers', {})
        return mapDetectedBrowsers(raw)
      } catch {
        return []
      }
    },
    sessionDetectBrowsersForClientHost: async () => {
      try {
        const raw = await callCdp('browser.cdp.detectBrowsers', {})
        return mapDetectedBrowsers(raw)
      } catch {
        return null
      }
    },
    sessionImportFromBrowser: async (args) => {
      try {
        const res = await callCdp<Record<string, unknown>>(
          'browser.cdp.importCookies',
          asRecord(args)
        )
        return toCookieImportResult(args.profileId, res)
      } catch (error) {
        return {
          ok: false,
          reason: errorMessage(error)
        }
      }
    },
    sessionImportFromBrowserForClientHost: async (args) => {
      try {
        const res = await callCdp<Record<string, unknown>>(
          'browser.cdp.importCookies',
          asRecord(args)
        )
        return toCookieImportResult(args.profileId, res)
      } catch (error) {
        return {
          ok: false,
          reason: errorMessage(error)
        }
      }
    },
    sessionClientRouteImportSources: async () => ({}),
    sessionGoogleCookieClearTarget: async () => null,
    sessionClearGoogleCookies: async () => {
      try {
        await callCdp('browser.cdp.clearCookies', {})
        return 'cleared' as Awaited<ReturnType<BrowserApi['sessionClearGoogleCookies']>>
      } catch {
        return 'unverified' as const
      }
    },
    sessionClearCookies: async ({ profileId }) => {
      try {
        const res = await callCdp<Record<string, unknown>>('browser.cdp.clearCookies', {
          profileId
        })
        return Boolean(res.cleared ?? res.ok)
      } catch {
        return false
      }
    },
    sessionClearCookiesForClientHost: async ({ profileId }) => {
      try {
        const res = await callCdp<Record<string, unknown>>('browser.cdp.clearCookies', {
          profileId
        })
        return Boolean(res.cleared ?? res.ok)
      } catch {
        return null
      }
    },
    sessionClearCookiesForSshHost: async ({ profileId }) => {
      try {
        const res = await callCdp<Record<string, unknown>>('browser.cdp.clearCookies', {
          profileId
        })
        return Boolean(res.cleared ?? res.ok)
      } catch {
        return false
      }
    },

    // Site permissions persisted per profile
    sitePermissionsList: async ({ profileId }) => {
      const all = await readSettingJson<
        Record<string, Awaited<ReturnType<BrowserApi['sitePermissionsList']>>>
      >(transport, BROWSER_SITE_PERMISSIONS_SETTINGS_KEY, {})
      return all[profileId] ?? []
    },
    sitePermissionsSet: async ({ profileId, origin, permission, decision }) => {
      const all = await readSettingJson<
        Record<string, Awaited<ReturnType<BrowserApi['sitePermissionsList']>>>
      >(transport, BROWSER_SITE_PERMISSIONS_SETTINGS_KEY, {})
      const existing = [...(all[profileId] ?? [])]
      const index = existing.findIndex((entry) => entry.origin === origin)
      const currentEntry = index >= 0 ? existing[index] : undefined
      const nextDecisions = { ...(currentEntry?.decisions ?? {}) }
      if (decision === null) {
        delete nextDecisions[permission]
      } else {
        nextDecisions[permission] = decision
      }
      const hasAny = Object.keys(nextDecisions).length > 0
      if (index >= 0) {
        if (hasAny) {
          existing[index] = { origin, decisions: nextDecisions }
        } else {
          existing.splice(index, 1)
        }
      } else if (hasAny) {
        existing.push({ origin, decisions: nextDecisions })
      }
      all[profileId] = existing
      await writeSettingJson(transport, BROWSER_SITE_PERMISSIONS_SETTINGS_KEY, all)
      return existing
    },
    notifyActiveTabChanged: async () => true,

    // Agent presence, passkeys, audio & extensions (clean desktop defaults)
    onAgentInputFocusGuard: () => noopUnsubscribe,
    agentInputFocusGuardReady: () => {},
    onAgentActivity: () => noopUnsubscribe,
    onAgentCursor: () => noopUnsubscribe,
    agentCursorArrived: () => {},
    onWebAuthnAccountRequest: () => noopUnsubscribe,
    onWebAuthnAccountRequestClosed: () => noopUnsubscribe,
    respondWebAuthnAccount: async () => false,
    onPasskeyRequestChanged: () => noopUnsubscribe,
    listPasskeyRequests: async () => [],
    cancelPasskeyRequest: async () => false,
    setPageAudioMuted: async () => true,
    onAudioStateChanged: () => noopUnsubscribe,
    onAudioMutedChanged: () => noopUnsubscribe,
    extensionsList: async () => ({ active: false, extensions: [] }),
    extensionsSetEnabled: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    extensionsRemove: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    extensionsLoadUnpacked: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    extensionsReload: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    extensionsOpenOptions: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    extensionsReviewUpdate: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    onExtensionsChanged: () => noopUnsubscribe,
    extensionsToolbarState: async () => null,
    extensionsSetPinned: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    extensionsActivateAction: async () => ({
      ok: false,
      error: 'Chrome extensions are not loaded in headless CDP mode.'
    }),
    extensionsPageIcon: async () => null,
    onExtensionsToolbarChanged: () => noopUnsubscribe,
    onExtensionsPopupRequested: () => noopUnsubscribe,
    onRequestTabActivate: () => noopUnsubscribe,
    replyTabActivate: () => {},
    extensionsInstallFromWebStore: async () => ({
      status: 'failed',
      error: 'Chrome Web Store installs are not supported in headless CDP mode.'
    }),
    onExtensionInstallPrompt: () => noopUnsubscribe,
    onExtensionInstallPromptClosed: () => noopUnsubscribe,
    respondExtensionInstallPrompt: async () => false,
    extensionsContextMenuClick: async () => false,
    extensionsActionContextMenu: async () => null
  }

  return api as PreloadApi['browser']
}
