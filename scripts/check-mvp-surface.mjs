#!/usr/bin/env node
/**
 * Permanent deterministic MVP surface completeness gate.
 * Formula: Gap = Expected \ RealSupply \ ExplicitAllowlist = 0
 *
 * Checks:
 *  1. Zero phantom transport.call('x') calls targeting non-existent Rust RPCs.
 *  2. Zero unhandled UI Runtime RPCs (would hit method_not_found at runtime).
 *  3. Zero unallowlisted static *_CONTRACTS fake stub tables in the TS bridge.
 *  4. Zero unallowlisted err('unsupported') returns in the TS bridge.
 *  5. Zero unallowlisted window.api.* namespaces falling into Proxy fallback.
 *  6. Zero Desktop-visible window.api.* namespaces inheriting web-only desktop rejections.
 *  7. Desktop bundle config includes harpia-cli sidecar (externalBin).
 *
 * Usage:
 *   node scripts/check-mvp-surface.mjs           # enforces Gap == 0 (exit 2 on violations)
 *   node scripts/check-mvp-surface.mjs --report  # prints full JSON summary without failing
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

function walk(relDir, exts, out = []) {
  const abs = path.join(ROOT, relDir)
  if (!fs.existsSync(abs)) return out
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name)
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'target', '.git'].includes(entry.name)) continue
      walk(rel, exts, out)
    } else if (
      exts.some((ext) => entry.name.endsWith(ext)) &&
      !entry.name.includes('.test.') &&
      !entry.name.includes('.spec.')
    ) {
      out.push(rel)
    }
  }
  return out
}

function lineOf(src, index) {
  let line = 1
  for (let i = 0; i < index; i++) {
    if (src.charCodeAt(i) === 10) line++
  }
  return line
}

const allowlist = JSON.parse(read('scripts/mvp-surface-allowlist.json'))
const excludedRpcs = new Set(allowlist.excludedRuntimeRpcs || [])
const excludedNamespaces = new Set(allowlist.excludedWindowApiNamespaces || [])
const excludedPhantomCalls = new Set(allowlist.excludedPhantomTransportCalls || [])

// 1. Extract all Rust RPC handlers in crates/harpia-core/src/*.rs
const rustCoreFiles = walk('crates/harpia-core/src', ['.rs'])
const rustRpcMap = new Map()
for (const rel of rustCoreFiles) {
  const src = read(rel)
  for (const m of src.matchAll(/^\s*"([a-zA-Z0-9_.-]+)"\s*=>/gm)) {
    if (!rustRpcMap.has(m[1])) rustRpcMap.set(m[1], `${rel}:${lineOf(src, m.index)}`)
  }
  for (const m of src.matchAll(/^\s*((?:"[a-zA-Z0-9_.-]+"\s*\|\s*)+"[a-zA-Z0-9_.-]+")\s*=>/gm)) {
    const loc = `${rel}:${lineOf(src, m.index)}`
    for (const s of m[1].matchAll(/"([a-zA-Z0-9_.-]+)"/g)) {
      if (!rustRpcMap.has(s[1])) rustRpcMap.set(s[1], loc)
    }
  }
}

// 2. Check all transport.call('...') in bridge + desktop + web
const tsBridgeAndAppFiles = [
  ...walk('packages/studio-ui/src/bridge', ['.ts', '.tsx']),
  ...walk('packages/studio-ui/src/renderer/src', ['.ts', '.tsx']),
  ...walk('apps/desktop/src', ['.ts', '.tsx']),
  ...walk('apps/web/src', ['.ts', '.tsx'])
]

const phantomTransportCalls = []
for (const rel of tsBridgeAndAppFiles) {
  const src = read(rel)
  for (const m of src.matchAll(/\btransport\.call\s*(?:<[\s\S]{0,160}?>)?\s*\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
    const method = m[1]
    if (!rustRpcMap.has(method) && !excludedPhantomCalls.has(method)) {
      phantomTransportCalls.push({ method, location: `${rel}:${lineOf(src, m.index)}` })
    }
  }
}

// 3. Extract all Runtime RPCs called by renderer UI
const rendererFiles = walk('packages/studio-ui/src/renderer/src', ['.ts', '.tsx'])
const uiRpcCalls = new Map()
for (const rel of rendererFiles) {
  const src = read(rel)
  for (const m of src.matchAll(/\b(callRuntimeRpc|callRuntimeResult|subscribeRuntimeRpc)\s*(?:<[\s\S]{0,120}?>)?\s*\([^,)]+,\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
    const method = m[2]
    if (!uiRpcCalls.has(method)) uiRpcCalls.set(method, `${rel}:${lineOf(src, m.index)}`)
  }
  for (const m of src.matchAll(/\b(?:runtimeClient|client)\.(call|subscribe)\s*(?:<[\s\S]{0,120}?>)?\s*\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
    const method = m[2]
    if (!uiRpcCalls.has(method)) uiRpcCalls.set(method, `${rel}:${lineOf(src, m.index)}`)
  }
}

// Gather all bridge files (including modular handlers in packages/studio-ui/src/bridge/modules)
const bridgeFiles = walk('packages/studio-ui/src/bridge', ['.ts', '.tsx'])
const staticContractStubs = new Map()
const handledBridgeCases = new Map()
const explicitUnsupportedCases = new Map()

for (const rel of bridgeFiles) {
  const src = read(rel)
  for (const tm of src.matchAll(/const\s+([A-Z0-9_]+_CONTRACTS)\s*(?::\s*[^=]+)?=\s*\{([\s\S]*?)^\}/gm)) {
    const table = tm[1]
    const blockStart = tm.index
    for (const em of tm[2].matchAll(/^\s*'([a-zA-Z0-9_.-]+)'\s*:/gm)) {
      staticContractStubs.set(em[1], `${rel}:${lineOf(src, blockStart + em.index)} (${table})`)
    }
  }
  const caseMatches = [
    ...src.matchAll(/(?:case\s+'([a-zA-Z0-9_.-]+)'\s*:|method\s*===\s*'([a-zA-Z0-9_.-]+)'|^\s*'([a-zA-Z0-9_.-]+)'\s*:\s*(?:async\s*)?\()/gm)
  ]
  for (let i = 0; i < caseMatches.length; i++) {
    const m = caseMatches[i]
    const method = m[1] || m[2] || m[3]
    const start = m.index
    let end = Math.min(src.length, start + 2500)
    for (let j = i + 1; j < caseMatches.length; j++) {
      const gap = src.slice(caseMatches[j - 1].index + caseMatches[j - 1][0].length, caseMatches[j].index).trim()
      if (gap.length > 0) {
        end = Math.min(end, caseMatches[j].index)
        break
      }
    }
    const slice = src.slice(start, end)
    const loc = `${rel}:${lineOf(src, start)}`
    if (/err\s*\(\s*['"]unsupported['"]/.test(slice)) {
      explicitUnsupportedCases.set(method, loc)
    } else if (!handledBridgeCases.has(method)) {
      handledBridgeCases.set(method, loc)
    }
  }
}

const unhandledUiRpcs = []
const unallowlistedStaticStubs = []
const unallowlistedUnsupported = []

for (const [method, caller] of [...uiRpcCalls.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  if (excludedRpcs.has(method)) continue
  if (staticContractStubs.has(method)) {
    unallowlistedStaticStubs.push({ method, stub: staticContractStubs.get(method), caller })
    continue
  }
  if (explicitUnsupportedCases.has(method)) {
    unallowlistedUnsupported.push({ method, where: explicitUnsupportedCases.get(method), caller })
    continue
  }
  if (!handledBridgeCases.has(method) && !rustRpcMap.has(method)) {
    unhandledUiRpcs.push({ method, caller })
  }
}

// 4. Check window.api.<ns> namespaces used by UI against install-harpia-api.ts & web-preload-api.ts
const uiApiNamespaces = new Map()
for (const rel of rendererFiles) {
  if (rel.includes('/web/preload-api/') || rel.endsWith('/web/web-preload-api.ts')) continue
  const src = read(rel)
  for (const m of src.matchAll(/\bwindow\.api(?:\?\.|\.)([a-zA-Z0-9_]+)(?:\?\.|\.)([a-zA-Z0-9_]+)/g)) {
    if (!uiApiNamespaces.has(m[1])) uiApiNamespaces.set(m[1], new Set())
    uiApiNamespaces.get(m[1]).add(m[2])
  }
}

const installSrc = read('packages/studio-ui/src/bridge/install-harpia-api.ts')
const patchedStart = installSrc.indexOf('const patched')
const mergedStart = installSrc.indexOf('const mergedApi', patchedStart)
const patchedBlock = patchedStart >= 0 && mergedStart > patchedStart ? installSrc.slice(patchedStart, mergedStart) : installSrc
const desktopOverriddenNs = new Set()
for (const m of patchedBlock.matchAll(/^ {4}([a-zA-Z0-9_]+)\s*(?::|,)/gm)) {
  desktopOverriddenNs.add(m[1])
}
// Also capture spreads like `...createDesktopFooApis(...)`
for (const rel of walk('packages/studio-ui/src/bridge/modules', ['.ts', '.tsx'])) {
  const src = read(rel)
  for (const m of src.matchAll(/export\s+const\s+DESKTOP_API_NAMESPACES\s*=\s*\[([^\]]+)\]/g)) {
    for (const s of m[1].matchAll(/['"]([a-zA-Z0-9_]+)['"]/g)) {
      desktopOverriddenNs.add(s[1])
    }
  }
}

const webPreloadSrc = read('packages/studio-ui/src/renderer/src/web/web-preload-api.ts')
const webRetBlock = webPreloadSrc.slice(webPreloadSrc.indexOf('return {'))
const webPreloadNs = new Set()
for (const m of webRetBlock.matchAll(/^ {4}([a-zA-Z0-9_]+)\s*:/gm)) {
  webPreloadNs.add(m[1])
}
const preloadApiFiles = walk('packages/studio-ui/src/renderer/src/web/preload-api', ['.ts', '.tsx'])
const spreadFns = [...webRetBlock.matchAll(/\.\.\.(create[A-Za-z0-9_]+)\s*\(/g)].map((m) => m[1])
for (const fnName of spreadFns) {
  for (const rel of preloadApiFiles) {
    const src = read(rel)
    const idx = src.indexOf(`function ${fnName}`)
    if (idx >= 0) {
      const retPos = src.indexOf('return {', idx)
      if (retPos >= 0) {
        for (const km of src.slice(retPos, retPos + 6000).matchAll(/^ {4}([a-zA-Z0-9_]+)\s*:/gm)) {
          webPreloadNs.add(km[1])
        }
      }
    }
  }
}

const missingProxyFallback = []
for (const [ns, methods] of [...uiApiNamespaces.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  if (excludedNamespaces.has(ns)) continue
  if (!desktopOverriddenNs.has(ns) && !webPreloadNs.has(ns)) {
    missingProxyFallback.push({ namespace: ns, methods: [...methods].sort() })
  }
}

// 5. Check web-only desktop rejections in namespaces NOT overridden in Desktop
const rejectRe =
  /(unavailable in|only available in the desktop|only readable on the computer|not supported in the web|require desktop|requires the desktop|unavailable on web|unavailable in paired web|managed on the Harpia server|unavailable in the browser)/i
const webOnlyRejectsInUnoverriddenFiles = []
const fileToNsGuess = {
  'web-browser-api.ts': ['browser', 'emulator'],
  'web-agent-accounts-api.ts': ['claudeAccounts', 'codexAccounts', 'copilotAccounts', 'cursorAccounts', 'grokAccounts', 'opencodeGoCredentials', 'rateLimits'],
  'web-cli-api.ts': ['cli'],
  'web-terminal-api.ts': ['pty', 'ssh'],
  'web-diagnostics-api.ts': ['diagnostics', 'crashReports'],
  'web-updater-api.ts': ['updater'],
  'web-git-api.ts': ['git'],
  'web-github-api.ts': ['gh'],
  'web-jira-api.ts': ['jira'],
  'web-ai-vault-api.ts': ['aiVault'],
  'web-filesystem-api.ts': ['fs'],
  'web-clipboard-api.ts': ['clipboard'],
  'web-ui-api.ts': ['ui'],
  'web-host-capability-api.ts': ['skills', 'plugins', 'developerPermissions', 'computerUsePermissions'],
  'web-app-api.ts': ['app'],
  'web-repositories-api.ts': ['repos'],
  'web-worktrees-api.ts': ['worktrees']
}
for (const rel of preloadApiFiles) {
  const base = path.basename(rel)
  const namespaces = fileToNsGuess[base] || []
  const allOverriddenOrExcluded =
    namespaces.length > 0 &&
    namespaces.every((ns) => desktopOverriddenNs.has(ns) || excludedNamespaces.has(ns))
  if (allOverriddenOrExcluded) continue
  const src = read(rel)
  const lines = src.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (rejectRe.test(lines[i])) {
      webOnlyRejectsInUnoverriddenFiles.push({
        file: rel,
        line: i + 1,
        namespaces,
        text: lines[i].trim().slice(0, 100)
      })
    }
  }
}

// 6. Check Tauri bundle includes harpia-cli sidecar
const tauriConf = JSON.parse(read('apps/desktop/src-tauri/tauri.conf.json'))
const externalBins = tauriConf?.bundle?.externalBin || []
const hasCliSidecar = Array.isArray(externalBins) && externalBins.some((b) => String(b).includes('harpia'))

const summary = {
  rustHandlersTotal: rustRpcMap.size,
  phantomTransportCalls: phantomTransportCalls.length,
  unhandledUiRpcs: unhandledUiRpcs.length,
  unallowlistedStaticStubs: unallowlistedStaticStubs.length,
  unallowlistedUnsupported: unallowlistedUnsupported.length,
  missingProxyFallback: missingProxyFallback.length,
  webOnlyRejectsInUnoverriddenFiles: webOnlyRejectsInUnoverriddenFiles.length,
  hasCliSidecar
}

const totalGap =
  summary.phantomTransportCalls +
  summary.unhandledUiRpcs +
  summary.unallowlistedStaticStubs +
  summary.unallowlistedUnsupported +
  summary.missingProxyFallback +
  summary.webOnlyRejectsInUnoverriddenFiles +
  (summary.hasCliSidecar ? 0 : 1)

const reportOnly = process.argv.includes('--report')

if (reportOnly) {
  console.log(
    JSON.stringify(
      {
        totalGap,
        summary,
        phantomTransportCalls,
        unhandledUiRpcs,
        unallowlistedStaticStubs,
        unallowlistedUnsupported,
        missingProxyFallback,
        webOnlyRejectsInUnoverriddenFiles
      },
      null,
      2
    )
  )
  process.exit(0)
}

if (totalGap === 0) {
  console.log(
    `OK check:mvp-surface (Gap = 0): ${summary.rustHandlersTotal} Rust handlers, 0 phantom calls, 0 unhandled UI RPCs, 0 static stubs, 0 unsupported, 0 missing proxies, 0 unoverridden web-only rejects, CLI sidecar bundled.`
  )
  process.exit(0)
}

console.error(`FAIL check:mvp-surface (Gap = ${totalGap}):`)
console.error(JSON.stringify(summary, null, 2))
if (phantomTransportCalls.length) console.error('Phantom transport.call:', phantomTransportCalls.slice(0, 15))
if (unhandledUiRpcs.length) console.error('Unhandled UI RPCs:', unhandledUiRpcs.slice(0, 15))
if (unallowlistedStaticStubs.length) console.error('Static stub RPCs:', unallowlistedStaticStubs.slice(0, 15))
if (unallowlistedUnsupported.length) console.error('Explicit unsupported RPCs:', unallowlistedUnsupported.slice(0, 15))
if (missingProxyFallback.length) console.error('Missing Proxy fallback namespaces:', missingProxyFallback)
if (webOnlyRejectsInUnoverriddenFiles.length)
  console.error('Web-only rejects in unoverridden namespaces:', webOnlyRejectsInUnoverriddenFiles.slice(0, 15))
if (!hasCliSidecar) console.error('Missing harpia-cli sidecar in apps/desktop/src-tauri/tauri.conf.json bundle.externalBin')
process.exit(2)
