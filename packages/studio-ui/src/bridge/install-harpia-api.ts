import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../preload/api-types'
import { installWebPreloadApi } from '../renderer/src/web/web-preload-api'
import { withFallback } from '../renderer/src/web/preload-api/web-fallback-api'
import { webRuntimeState } from '../renderer/src/web/runtime/client/web-runtime-session'
import type { StoredWebRuntimeEnvironment } from '../renderer/src/web/pairing/web-runtime-environment'
import { HarpiaRuntimeClient } from './harpia-runtime-client'

const HARPIA_LOCAL_ENV_ID = 'harpia-local'

let installedTransport: HarpiaTransport | null = null

export function installHarpiaStudioApi(transport: HarpiaTransport): void {
  if (installedTransport === transport && window.api) {
    return
  }
  installedTransport = transport

  const createdAt = Date.now()
  const localEnv: StoredWebRuntimeEnvironment = {
    id: HARPIA_LOCAL_ENV_ID,
    name: 'Harpia Studio',
    runtimeId: 'harpia-local-runtime',
    createdAt,
    updatedAt: createdAt,
    pairingRevision: createdAt,
    compatibleEnvironmentIds: [],
    endpoints: [
      {
        kind: 'direct',
        url: window.location.origin,
        priority: 0,
        publicKeyB64: ''
      }
    ],
    connections: [
      {
        kind: 'direct',
        url: window.location.origin,
        priority: 0
      }
    ]
  } as unknown as StoredWebRuntimeEnvironment

  // Install the full Orca web preload API first (with safe fallback proxy).
  installWebPreloadApi()

  // Bind the active environment & client to HarpiaTransport (Rust backend).
  const harpiaClient = new HarpiaRuntimeClient({
    transport,
    environmentId: HARPIA_LOCAL_ENV_ID,
    pairingRevision: createdAt
  })
  webRuntimeState.activeEnvironment = localEnv
  webRuntimeState.activeClient = harpiaClient as unknown as typeof webRuntimeState.activeClient
  webRuntimeState.activeClientEnvironmentId = HARPIA_LOCAL_ENV_ID

  // Rebrand & enhance key desktop/local API hooks on window.api while preserving the fallback proxy.
  const baseApi = window.api as unknown as Record<string, Record<string, unknown>>
  const patchNs = (ns: string, overrides: Record<string, unknown>) => {
    const orig = baseApi[ns]
    const fallback = withFallback(overrides, [ns])
    return new Proxy(fallback as Record<string, unknown>, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && prop in overrides) {
          return overrides[prop]
        }
        if (orig) {
          const val = Reflect.get(orig, prop, orig)
          if (val !== undefined) return val
        }
        return Reflect.get(target, prop, receiver)
      }
    })
  }
  const tauriInvoke = (cmd: string): Promise<unknown> | null => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__
    return internals?.invoke ? internals.invoke(cmd) : null
  }
  const maximizeListeners = new Set<(maximized: boolean) => void>()

  const patched: Record<string, unknown> = {
    ui: patchNs('ui', {
      minimize: () => {
        void tauriInvoke('harpia_window_minimize')?.catch(() => {})
      },
      maximize: () => {
        const res = tauriInvoke('harpia_window_toggle_maximize')
        if (res) {
          void res
            .then((max) => {
              const boolVal = Boolean(max)
              for (const fn of maximizeListeners) fn(boolVal)
            })
            .catch(() => {})
        }
      },
      requestClose: () => {
        void tauriInvoke('harpia_window_close')?.catch(() => {})
      },
      isMaximized: async () => {
        const res = tauriInvoke('harpia_window_is_maximized')
        if (!res) return false
        return Boolean(await res.catch(() => false))
      },
      onMaximizeChanged: (cb: (maximized: boolean) => void) => {
        maximizeListeners.add(cb)
        return () => {
          maximizeListeners.delete(cb)
        }
      }
    }),
    app: patchNs('app', {
      getAppName: () => Promise.resolve('Harpia Studio'),
      getVersion: () => Promise.resolve('0.1.0')
    }),
    onboarding: patchNs('onboarding', {
      getState: () =>
        Promise.resolve({
          completed: true,
          dismissedTips: ['dictation-tip'],
          version: 1
        })
    }),
    worktrees: patchNs('worktrees', {
      list: async ({ repoId }: { repoId: string }) => {
        const detected = await (
          baseApi.worktrees as { listDetected?: (a: { repoId: string }) => Promise<{ worktrees: unknown[] }> }
        )?.listDetected?.({ repoId })
        return detected?.worktrees ?? []
      }
    }),
    settings: patchNs('settings', {
      get: async () => {
        const base = (await (baseApi.settings as { get?: () => Promise<Record<string, unknown>> })?.get?.()) ?? {}
        const hasExplicitSurface = localStorage.getItem('harpia.agentDefaultSurface.explicit') === '1'
        const hasExplicitTheme = localStorage.getItem('harpia.theme.explicit') === '1'
        return {
          ...base,
          theme: hasExplicitTheme ? (base.theme ?? 'dark') : 'dark',
          agentDefaultSurface: hasExplicitSurface ? base.agentDefaultSurface : 'chat',
          nativeChatProviders: {
            claude: true,
            codex: true,
            copilot: true,
            antigravity: true,
            gemini: true,
            ...((base.nativeChatProviders as Record<string, boolean> | undefined) ?? {})
          }
        }
      },
      set: async (patch: Record<string, unknown>) => {
        if (patch && 'agentDefaultSurface' in patch) {
          localStorage.setItem('harpia.agentDefaultSurface.explicit', '1')
        }
        if (patch && 'theme' in patch) {
          localStorage.setItem('harpia.theme.explicit', '1')
        }
        const baseSet = (baseApi.settings as { set?: (p: Record<string, unknown>) => Promise<unknown> })?.set
        const res = baseSet ? await baseSet(patch) : patch
        for (const [key, value] of Object.entries(patch ?? {})) {
          void transport.call('settings.set' as never, { key, value } as never).catch(() => {})
        }
        return res
      }
    }),
    cliVault: patchNs('cliVault', {
      list: async () => {
        const res = (await transport.call('vault.cli.list' as never, {} as never).catch(() => [])) as
          | { profiles?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
        const raw = Array.isArray(res) ? res : (res?.profiles ?? [])
        const entries = raw.map((item) => ({
          id: String(item.id ?? item.name ?? ''),
          name: String(item.name ?? item.id ?? ''),
          cli: String(item.cli ?? item.tool ?? 'custom'),
          accountLabel: typeof item.accountLabel === 'string' ? item.accountLabel : String(item.name ?? ''),
          fileNames: Array.isArray(item.fileNames) ? item.fileNames.map(String) : [],
          defaultArgs: Array.isArray(item.defaultArgs) ? item.defaultArgs.map(String) : [],
          accessMode: typeof item.accessMode === 'string' ? item.accessMode : 'ask',
          usage: {
            totalRuns: Number(item.totalRuns ?? 0),
            lastUsedAt: typeof item.lastUsedAt === 'number' ? item.lastUsedAt : null
          },
          createdAt: Number(item.createdAtMs ?? item.createdAt ?? Date.now())
        }))
        return { ok: true, value: entries }
      },
      getShieldStatus: async () => {
        const res = (await transport.call('vault.sandbox.status' as never, {} as never).catch(() => null)) as
          | Record<string, unknown>
          | null
        const enabled = Boolean(res?.enabled ?? false)
        return {
          available: Boolean(res?.available ?? true),
          enabled,
          backend: typeof res?.backend === 'string' ? res.backend : 'bubblewrap',
          platform: 'linux',
          pidIsolation: false,
          hiddenPaths: Array.isArray(res?.hiddenPaths) ? res.hiddenPaths.map(String) : [],
          detail: typeof res?.detail === 'string' ? res.detail : 'Bubblewrap OS sandbox ready',
          homePathOptions: [],
          config: {
            enabled,
            softScrubEnabled: true,
            isolatePid: false,
            disabledHomeSubpaths: [],
            fileRules: []
          }
        }
      },
      updateShieldConfig: async (patch: Record<string, unknown>) => {
        const enabled = Boolean(patch?.enabled ?? false)
        return {
          available: true,
          enabled,
          backend: 'bubblewrap',
          platform: 'linux',
          pidIsolation: Boolean(patch?.isolatePid ?? false),
          hiddenPaths: [],
          detail: enabled ? 'Bubblewrap OS sandbox active' : 'Bubblewrap OS sandbox ready',
          homePathOptions: [],
          config: {
            enabled,
            softScrubEnabled: Boolean(patch?.softScrubEnabled ?? true),
            isolatePid: Boolean(patch?.isolatePid ?? false),
            disabledHomeSubpaths: Array.isArray(patch?.disabledHomeSubpaths)
              ? patch.disabledHomeSubpaths.map(String)
              : [],
            fileRules: Array.isArray(patch?.fileRules) ? patch.fileRules : []
          }
        }
      }
    }),
    apiKeys: patchNs('apiKeys', {
      list: async () => {
        const res = (await transport.call('vault.apikey.list' as never, {} as never).catch(() => [])) as
          | { keys?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
        const raw = Array.isArray(res) ? res : (res?.keys ?? [])
        const entries = raw.map((item) => ({
          id: String(item.id ?? item.name ?? ''),
          name: String(item.name ?? item.id ?? ''),
          service: typeof item.service === 'string' ? item.service : String(item.name ?? 'custom'),
          allowedHosts: Array.isArray(item.allowedHosts) ? item.allowedHosts.map(String) : [],
          attach:
            item.attach && typeof item.attach === 'object'
              ? item.attach
              : { kind: 'header', header: String(item.headerName ?? 'Authorization'), prefix: 'Bearer ' },
          envAllowed: Boolean(item.envAllowed ?? false),
          usage: {
            totalRequests: Number(item.totalRequests ?? 0),
            lastUsedAt: typeof item.lastUsedAt === 'number' ? item.lastUsedAt : null
          },
          createdAt: Number(item.createdAtMs ?? item.createdAt ?? Date.now())
        }))
        return { ok: true, value: entries }
      }
    }),
    linear: patchNs('linear', {
      onLinkedIssueUpdated: () => () => {}
    }),
    agentPolicy: {
      getGlobal: () => transport.call('policy.global.get' as never, {} as never),
      setGlobal: (policy: unknown) => transport.call('policy.global.set' as never, policy as never),
      getProject: (projectId: string) =>
        transport.call('policy.project.get' as never, { projectId } as never),
      setProject: (policy: unknown) =>
        transport.call('policy.project.set' as never, policy as never),
      evaluate: (req: unknown) => transport.call('policy.evaluate' as never, req as never),
      request: (req: unknown) => transport.call('policy.request' as never, req as never),
      listPendingApprovals: () => transport.call('policy.approval.list' as never, {} as never),
      resolveApproval: (params: unknown) =>
        transport.call('policy.approval.resolve' as never, params as never),
      listGrants: (sessionId?: string) =>
        transport.call(
          'policy.grant.list' as never,
          (sessionId ? { sessionId } : {}) as never
        ),
      revokeGrant: (grantId: string) =>
        transport.call('policy.grant.revoke' as never, { grantId } as never),
      listAudit: (projectId?: string, limit = 100) =>
        transport.call(
          'policy.audit.list' as never,
          { ...(projectId ? { projectId } : {}), limit } as never
        ),
      inspectRepoTrust: (projectId: string) =>
        transport.call('policy.repo.inspect' as never, { projectId } as never),
      importRepoPolicy: (projectId: string) =>
        transport.call('policy.repo.import' as never, { projectId } as never),
      getBrokerInfo: () => transport.call('policy.broker.info' as never, {} as never),
      getHookSnippet: (agentId: string) =>
        transport.call('policy.hook.snippet' as never, { agentId } as never),
      installHook: (agentId: string) =>
        transport.call('policy.hook.install' as never, { agentId } as never),
      scanWorkspace: (workspaceId: string) =>
        transport.call('policy.workspace.scan' as never, { workspaceId } as never),
      onApprovalRequested: (cb: (req: unknown) => void) => {
        if (!transport.subscribe) return () => {}
        return transport.subscribe('policy.approval.requested', (evt) => {
          if (evt?.payload) cb(evt.payload)
        })
      },
      onApprovalResolved: (cb: (evt: unknown) => void) => {
        if (!transport.subscribe) return () => {}
        return transport.subscribe('policy.approval.resolved', (evt) => {
          if (evt?.payload) cb(evt.payload)
        })
      },
      onViolationDetected: (cb: (alert: unknown) => void) => {
        if (!transport.subscribe) return () => {}
        return transport.subscribe('policy.violation.detected', (evt) => {
          if (evt?.payload) cb(evt.payload)
        })
      }
    },
    runtimeEnvironments: patchNs('runtimeEnvironments', {
      wslHosts: undefined,
      portForwards: undefined
    })
  }
  window.api = new Proxy(baseApi, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in patched) {
        return patched[prop]
      }
      return Reflect.get(target, prop, receiver)
    }
  }) as unknown as PreloadApi
}
