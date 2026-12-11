#!/usr/bin/env node
/**
 * Interactive production E2E suite for Harpia Studio.
 *
 * Boots the real Rust `harpia serve --web-dir apps/web/dist` against an isolated
 * temp git repository and temp HARPIA_HOME, then systematically exercises:
 *   1. Clean production boot + splash dismissal + active workspace hydration
 *   2. Every Status Bar button, usage/account switcher & dropdown menu
 *   3. Every Activity Bar view (Workspaces, Activity, Tasks, Automations, AI Memory, Harpia Hub, Customize, Settings, Profile)
 *   4. Every Settings section + explicit Managed Sudo, MCP Servers, and Secrets & Vault content verification
 *   5. Core modals (Command Palette targeting quick-setup, mcp-plugins, harpia-cli; New Workspace)
 *   6. Golden Paths via live browser `window.api.runtime` against the real Rust backend:
 *      - Files: text write/read, writeIfUnchanged conflict detection, binary PNG safety, >800 KB staged upload
 *      - Quick Open (`files.searchPaths`) & Global Search (`files.search`)
 *      - Git Source Control (expanded nested untracked, stage, commit, history, createBranch, switchBranch, branchCompare)
 *      - PTY lifecycle (`terminal.create`, `terminal.write`, `terminal.wait`, `terminal.kill`)
 *      - AI Memory CRUD + lint maintenance (`writePage`, `listPages`, `readPage`, `runMaintenance`, `deletePage`)
 *      - Automations CRUD + runNow (`create`, `list`, `update`, `runNow`, `delete`)
 *
 * Fails immediately on any `pageerror`, real `console.error`, rendered Error Boundary,
 * or if any required UI surface or Golden Path fails.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')
const WEB_DIST = path.join(REPO_ROOT, 'apps/web/dist')
const require = createRequire(import.meta.url)

const ERROR_BOUNDARY_MARKERS = [
  'hit an error',
  'Renderer Error',
  'Something went wrong',
  'Unexpected Application Error'
]

function findHarpiaBinary() {
  for (const rel of ['target/release/harpia', 'target/debug/harpia']) {
    const candidate = path.join(REPO_ROOT, rel)
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error('Compiled harpia binary not found in target/debug or target/release. Run `cargo build -p harpia-cli` first.')
}

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE_PATH,
    'playwright',
    'playwright-core',
    '/home/jpster/repos/orca/node_modules/playwright',
    '/home/jpster/repos/orca/node_modules/playwright-core'
  ].filter(Boolean)

  for (const candidate of candidates) {
    try {
      return require(candidate)
    } catch {
      // try next candidate
    }
  }
  throw new Error('Playwright module not found. Set PLAYWRIGHT_MODULE_PATH or install playwright.')
}

function findChromiumExecutable(playwright) {
  const envExe = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (envExe && fs.existsSync(envExe)) return envExe
  try {
    const bundled = playwright.chromium.executablePath()
    if (bundled && fs.existsSync(bundled)) return bundled
  } catch {
    // ignore
  }
  for (const sysExe of [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/brave-browser'
  ]) {
    if (fs.existsSync(sysExe)) return sysExe
  }
  return null
}

function findWebKitAvailable(playwright) {
  try {
    const bundled = playwright.webkit?.executablePath?.()
    return Boolean(bundled && fs.existsSync(bundled))
  } catch {
    return false
  }
}

async function rpcCall(baseUrl, method, params = {}) {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, method, params })
  })
  const json = await resp.json()
  if (!json.ok) {
    throw new Error(`RPC ${method} failed: ${json.error?.message ?? JSON.stringify(json)}`)
  }
  return json.result
}

async function assertNoErrorBoundary(page, stage) {
  const hit = await page.evaluate((markers) => {
    const text = document.body?.innerText ?? ''
    for (const marker of markers) {
      if (text.includes(marker)) {
        const idx = text.indexOf(marker)
        return { marker, snippet: text.slice(Math.max(0, idx - 60), idx + 180) }
      }
    }
    return null
  }, ERROR_BOUNDARY_MARKERS)
  if (hit) {
    throw new Error(`Error Boundary rendered at stage "${stage}" (matched "${hit.marker}"):\n${hit.snippet}`)
  }
}

async function getVisibleButtons(page) {
  return page.evaluate(() => {
    const docRect = document.documentElement.getBoundingClientRect()
    const bodyRect = document.body.getBoundingClientRect()
    const maxY = Math.max(window.innerHeight, bodyRect.height, docRect.height)
    const buttons = Array.from(document.querySelectorAll('button'))
    return buttons
      .map((el, index) => {
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        const visible =
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== 'hidden' &&
          style.display !== 'none' &&
          !el.disabled
        const label =
          el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60)
        return {
          index,
          label,
          ariaLabel: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
          text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          bottomDist: Math.round(maxY - rect.bottom),
          visible
        }
      })
      .filter((b) => b.visible)
  })
}

async function clickButtonByDomIndex(page, index) {
  await page.evaluate((idx) => {
    const btn = document.querySelectorAll('button')[idx]
    if (btn && btn instanceof HTMLElement) {
      btn.click()
    }
  }, index)
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Golden Path assertion failed: ${message}`)
  }
}

// Valid 1x1 RGBA PNG binary fixture (67 bytes, magic header 89 50 4E 47 0D 0A 1A 0A).
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

async function callBrowserRuntime(page, method, params = {}) {
  return page.evaluate(
    async ({ rpcMethod, rpcParams }) => {
      const api = window.api
      if (!api?.runtime?.call) {
        throw new Error('window.api.runtime.call is not installed in browser context')
      }
      return Promise.race([
        api.runtime.call({ method: rpcMethod, params: rpcParams }),
        new Promise((_, reject) =>
          setTimeout(async () => {
            let httpPing = 'unknown'
            try {
              const ctrl = new AbortController()
              const t = setTimeout(() => ctrl.abort(), 2000)
              const r = await fetch('/api/rpc', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: 'diag-ping', method: 'system.ping', params: {} }),
                signal: ctrl.signal
              })
              clearTimeout(t)
              httpPing = `${r.status} ${await r.text()}`
            } catch (e) {
              httpPing = `err:${String(e)}`
            }
            const rtStatus = api.runtime.getStatus?.()
            reject(
              new Error(
                `RPC timeout (15s) on "${rpcMethod}" | httpPing=${httpPing} | runtimeStatus=${JSON.stringify(rtStatus)}`
              )
            )
          }, 15_000)
        )
      ])
    },
    { rpcMethod: method, rpcParams: params }
  )
}

async function verifySettingsGoldenPaths(page, engineName) {
  // Ensure Settings view is active.
  await page.evaluate(() => {
    const btn = document.querySelector('button[aria-label="Settings"], button[data-app-rail-item="settings"]')
    if (btn instanceof HTMLElement && btn.getAttribute('aria-current') !== 'page') {
      btn.click()
    }
  })
  await page.waitForTimeout(500)

  // 1a. Managed Sudo under Security & Privacy must render real interactive content (not blank).
  const clickedSecurity = await page.evaluate(() => {
    const hub =
      document.querySelector('button[aria-controls="settings-hub-panel-security-privacy"]') ||
      Array.from(document.querySelectorAll('button')).find((el) =>
        /Security\s*&\s*Privacy/i.test(el.textContent || '')
      )
    if (!(hub instanceof HTMLElement)) return false
    if (hub.getAttribute('aria-expanded') !== 'true') {
      hub.click()
    }
    return true
  })
  assert(clickedSecurity, `${engineName}: Security & Privacy settings hub button not found`)
  await page.waitForTimeout(350)

  await page.evaluate(() => {
    const panel = document.getElementById('settings-hub-panel-security-privacy')
    const scope = panel || document
    const btn = Array.from(scope.querySelectorAll('button')).find((el) =>
      /Managed Sudo/i.test(el.textContent || '')
    )
    if (btn instanceof HTMLElement) {
      btn.click()
    }
  })

  await page.waitForFunction(
    () => {
      const text = document.body?.innerText || ''
      return /Managed Sudo/i.test(text) && /sudo|elevated|rule|session|approval/i.test(text)
    },
    { timeout: 10_000 }
  )
  await assertNoErrorBoundary(page, `${engineName}:golden:settings-managed-sudo`)

  const sudoContent = await page.evaluate(() => {
    const section = document.getElementById('managed-sudo') || document.querySelector('main') || document.body
    return (section?.innerText || '').trim()
  })
  assert(
    sudoContent.length >= 60 && /Managed Sudo/i.test(sudoContent),
    `${engineName}: Managed Sudo rendered blank or incomplete content (length=${sudoContent.length})`
  )

  // 1b. MCP Servers section renders cleanly.
  const clickedMcpHub = await page.evaluate(() => {
    const hub =
      document.querySelector('button[aria-controls="settings-hub-panel-mcp-plugins"]') ||
      Array.from(document.querySelectorAll('button')).find((el) =>
        /MCP\s*&\s*Plugins/i.test(el.textContent || '')
      )
    if (!(hub instanceof HTMLElement)) return false
    if (hub.getAttribute('aria-expanded') !== 'true') {
      hub.click()
    }
    return true
  })
  assert(clickedMcpHub, `${engineName}: MCP & Plugins settings hub button not found`)
  await page.waitForTimeout(350)

  await page.evaluate(() => {
    const panel = document.getElementById('settings-hub-panel-mcp-plugins')
    const scope = panel || document
    const btn = Array.from(scope.querySelectorAll('button')).find((el) =>
      /MCP Servers/i.test(el.textContent || '')
    )
    if (btn instanceof HTMLElement) {
      btn.click()
    }
  })
  await page.waitForFunction(
    () => /MCP/i.test(document.body?.innerText || '') && /server|plugin/i.test(document.body?.innerText || ''),
    { timeout: 10_000 }
  )
  await assertNoErrorBoundary(page, `${engineName}:golden:settings-mcp-servers`)

  // 1c. Secrets & Vault section renders cleanly.
  const clickedVault = await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((el) =>
      /Secrets\s*&\s*Vault/i.test(el.textContent || '')
    )
    if (!(btn instanceof HTMLElement)) return false
    btn.click()
    return true
  })
  assert(clickedVault, `${engineName}: Secrets & Vault settings hub button not found`)
  await page.waitForFunction(
    () => /Vault|Secret/i.test(document.body?.innerText || '') && /API|Shield|CLI|Scoped/i.test(document.body?.innerText || ''),
    { timeout: 10_000 }
  )
  await assertNoErrorBoundary(page, `${engineName}:golden:settings-secrets-vault`)

  console.log(`  [ok] ${engineName} Golden Path 1: Settings (Managed Sudo, MCP Servers, Secrets & Vault)`)
}

async function verifyCommandPaletteGoldenPaths(page, engineName) {
  const targets = [
    { label: 'quick-setup', query: 'Settings: Quick Setup', expectPattern: /Quick Setup/i },
    { label: 'mcp-plugins', query: 'Settings: MCP & Plugins', expectPattern: /MCP|Plugins/i },
    { label: 'harpia-cli', query: 'Settings: Harpia CLI', expectPattern: /Harpia CLI|CLI/i }
  ]

  const commandPaletteShortcut = await page.evaluate(() =>
    /mac/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`)
      ? 'Meta+Shift+P'
      : 'Control+Shift+P'
  )

  for (const target of targets) {
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
    })
    await page.keyboard.press(commandPaletteShortcut)
    const dialog = page.locator('[role="dialog"][aria-label="Command Palette"]')
    try {
      await dialog.waitFor({ state: 'visible', timeout: 3_000 })
    } catch {
      const fallbackShortcut =
        commandPaletteShortcut === 'Meta+Shift+P' ? 'Control+Shift+P' : 'Meta+Shift+P'
      await page.keyboard.press(fallbackShortcut)
      await dialog.waitFor({ state: 'visible', timeout: 6_000 })
    }

    const input = dialog.locator('input[aria-label="Type a command"]')
    await input.fill(target.query)
    await page.waitForTimeout(200)

    const option = dialog.locator('[role="option"]', { hasText: target.query }).first()
    assert((await option.count()) > 0, `${engineName}: Command Palette missing option "${target.query}"`)
    await option.click()
    await page.waitForTimeout(450)
    await assertNoErrorBoundary(page, `${engineName}:golden:command-palette:${target.label}`)

    const bodyText = await page.evaluate(() => document.body?.innerText || '')
    assert(
      target.expectPattern.test(bodyText),
      `${engineName}: Command Palette target "${target.label}" did not render expected content`
    )
  }

  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)
  console.log(`  [ok] ${engineName} Golden Path 2: Command Palette (quick-setup, mcp-plugins, harpia-cli)`)
}

async function verifyRuntimeGoldenPaths(page, engineName, ctx) {
  const { workspaceId, workspacePath, projectId } = ctx
  assert(workspaceId && workspacePath, `${engineName}: seeded workspace metadata missing`)

  // Warm the browser HarpiaRuntimeClient workspace cache via worktree.list.
  const wtList = await callBrowserRuntime(page, 'worktree.list', {})
  assert(wtList?.ok === true, `${engineName}: worktree.list failed: ${JSON.stringify(wtList)}`)

  // ---------------------------------------------------------------------------
  // Golden Path 3: Files, Binary Safety & >720 KB Staged Upload
  // ---------------------------------------------------------------------------
  const textRel = `e2e-text-${engineName}.txt`
  const writeRes = await callBrowserRuntime(page, 'files.write', {
    worktree: workspaceId,
    relativePath: textRel,
    content: 'initial e2e content v1\n'
  })
  assert(writeRes?.ok === true, `${engineName}: files.write failed: ${JSON.stringify(writeRes)}`)

  const readRes = await callBrowserRuntime(page, 'files.read', {
    worktree: workspaceId,
    relativePath: textRel
  })
  assert(readRes?.ok === true, `${engineName}: files.read failed: ${JSON.stringify(readRes)}`)
  assert(readRes.result.content === 'initial e2e content v1\n', `${engineName}: files.read content mismatch`)
  assert(readRes.result.isBinary === false, `${engineName}: text file unexpectedly flagged binary`)
  const originalSha = readRes.result.sha256
  assert(typeof originalSha === 'string' && originalSha.length > 0, `${engineName}: files.read missing sha256`)

  // Simulate external disk edit, then verify writeIfUnchanged detects conflict without clobbering.
  const diskTextPath = path.join(workspacePath, textRel)
  fs.writeFileSync(diskTextPath, 'external disk edit v2\n', 'utf8')

  const conflictRes = await callBrowserRuntime(page, 'files.writeIfUnchanged', {
    worktree: workspaceId,
    relativePath: textRel,
    content: 'stale clobber attempt v3\n',
    expectedSha256: originalSha
  })
  assert(conflictRes?.ok === true, `${engineName}: files.writeIfUnchanged RPC envelope failed: ${JSON.stringify(conflictRes)}`)
  assert(
    conflictRes.result?.ok === false && conflictRes.result?.diskConflict === 'changed',
    `${engineName}: files.writeIfUnchanged did not report disk conflict: ${JSON.stringify(conflictRes.result)}`
  )
  assert(
    fs.readFileSync(diskTextPath, 'utf8') === 'external disk edit v2\n',
    `${engineName}: files.writeIfUnchanged clobbered external disk edit`
  )
  fs.rmSync(diskTextPath, { force: true })

  // Binary PNG safety: files.read must report binary (never editable empty text) and readPreview must return valid PNG.
  const pngDiskPath = path.join(workspacePath, 'assets/pixel.png')
  const pngBytesBefore = fs.readFileSync(pngDiskPath)
  const pngReadRes = await callBrowserRuntime(page, 'files.read', {
    worktree: workspaceId,
    relativePath: 'assets/pixel.png'
  })
  const reportedBinary =
    (pngReadRes?.ok === false && pngReadRes?.error?.code === 'binary_file') ||
    (pngReadRes?.ok === true && pngReadRes?.result?.isBinary === true)
  assert(
    reportedBinary,
    `${engineName}: files.read on PNG must report binary (not editable text): ${JSON.stringify(pngReadRes)}`
  )

  const pngPreviewRes = await callBrowserRuntime(page, 'files.readPreview', {
    worktree: workspaceId,
    relativePath: 'assets/pixel.png'
  })
  assert(pngPreviewRes?.ok === true, `${engineName}: files.readPreview failed: ${JSON.stringify(pngPreviewRes)}`)
  assert(pngPreviewRes.result?.isBinary === true, `${engineName}: PNG preview missing isBinary=true`)
  assert(pngPreviewRes.result?.isImage === true, `${engineName}: PNG preview missing isImage=true`)
  const decodedPng = Buffer.from(String(pngPreviewRes.result?.base64 || ''), 'base64')
  assert(
    Buffer.compare(decodedPng, pngBytesBefore) === 0,
    `${engineName}: PNG preview base64 bytes do not match original PNG`
  )
  assert(
    Buffer.compare(fs.readFileSync(pngDiskPath), pngBytesBefore) === 0,
    `${engineName}: PNG file on disk was modified during read/preview`
  )

  // Staged upload for >800 KB payload (startUpload -> appendUploadChunk -> commitUpload).
  const largeRel = `e2e-large-${engineName}.txt`
  const largeDiskPath = path.join(workspacePath, largeRel)
  const totalBytes = 820 * 1024 // 839,680 bytes (> 720 KB & > 800 KB)
  const chunkCount = 4
  const chunkSize = totalBytes / chunkCount
  const startRes = await callBrowserRuntime(page, 'files.startUpload', {
    worktree: workspaceId,
    relativePath: largeRel,
    totalBytes
  })
  assert(startRes?.ok === true && startRes.result?.uploadId, `${engineName}: files.startUpload failed: ${JSON.stringify(startRes)}`)
  const uploadId = startRes.result.uploadId

  let expectedReceived = 0
  for (let i = 0; i < chunkCount; i += 1) {
    const chunkStr = String.fromCharCode(65 + i).repeat(chunkSize)
    const contentBase64 = Buffer.from(chunkStr, 'utf8').toString('base64')
    const appendRes = await callBrowserRuntime(page, 'files.appendUploadChunk', {
      uploadId,
      contentBase64
    })
    expectedReceived += chunkSize
    assert(
      appendRes?.ok === true && appendRes.result?.bytesReceived === expectedReceived,
      `${engineName}: files.appendUploadChunk[${i}] failed: ${JSON.stringify(appendRes)}`
    )
  }

  const commitUploadRes = await callBrowserRuntime(page, 'files.commitUpload', { uploadId })
  assert(
    commitUploadRes?.ok === true &&
      commitUploadRes.result?.ok === true &&
      commitUploadRes.result?.bytesWritten === totalBytes,
    `${engineName}: files.commitUpload failed: ${JSON.stringify(commitUploadRes)}`
  )
  const writtenStat = fs.statSync(largeDiskPath)
  assert(
    writtenStat.size === totalBytes,
    `${engineName}: staged upload disk size mismatch (expected ${totalBytes}, got ${writtenStat.size})`
  )
  fs.rmSync(largeDiskPath, { force: true })
  console.log(`  [ok] ${engineName} Golden Path 3: Files, writeIfUnchanged conflict, PNG safety & ${totalBytes}B staged upload`)

  // ---------------------------------------------------------------------------
  // Golden Path 4: Quick Open (files.searchPaths) & Global Search (files.search)
  // ---------------------------------------------------------------------------
  const quickOpenRes = await callBrowserRuntime(page, 'files.searchPaths', {
    worktree: workspaceId,
    query: 'hello.ts'
  })
  assert(quickOpenRes?.ok === true, `${engineName}: files.searchPaths failed: ${JSON.stringify(quickOpenRes)}`)
  assert(
    quickOpenRes.result?.quickOpenSearchVersion === 3,
    `${engineName}: expected quickOpenSearchVersion=3, got ${quickOpenRes.result?.quickOpenSearchVersion}`
  )
  assert(
    Array.isArray(quickOpenRes.result?.files) &&
      quickOpenRes.result.files.some((f) => f.relativePath === 'src/nested/hello.ts'),
    `${engineName}: files.searchPaths missed src/nested/hello.ts: ${JSON.stringify(quickOpenRes.result)}`
  )

  const globalSearchRes = await callBrowserRuntime(page, 'files.search', {
    worktree: workspaceId,
    query: 'HARPIA_E2E_SEARCH_NEEDLE_2026'
  })
  assert(globalSearchRes?.ok === true, `${engineName}: files.search failed: ${JSON.stringify(globalSearchRes)}`)
  assert(
    Array.isArray(globalSearchRes.result?.files) &&
      globalSearchRes.result.files.some(
        (f) => f.relativePath === 'src/nested/hello.ts' && Array.isArray(f.matches) && f.matches.length > 0
      ),
    `${engineName}: files.search missed needle in src/nested/hello.ts: ${JSON.stringify(globalSearchRes.result)}`
  )
  console.log(`  [ok] ${engineName} Golden Path 4: Quick Open (v3) & Global Search`)

  // ---------------------------------------------------------------------------
  // Golden Path 5: Git Source Control
  // ---------------------------------------------------------------------------
  const nestedSubdir = `sub-${engineName}`
  const nestedUntrackedRel = `${nestedSubdir}/untracked.txt`
  fs.mkdirSync(path.join(workspacePath, nestedSubdir), { recursive: true })
  fs.writeFileSync(path.join(workspacePath, nestedUntrackedRel), `nested untracked ${engineName}\n`, 'utf8')

  const gitStatusRes = await callBrowserRuntime(page, 'git.status', { worktree: workspaceId })
  assert(gitStatusRes?.ok === true, `${engineName}: git.status failed: ${JSON.stringify(gitStatusRes)}`)
  const statusEntries = Array.isArray(gitStatusRes.result?.entries) ? gitStatusRes.result.entries : []
  assert(
    statusEntries.some((e) => e.path === nestedUntrackedRel),
    `${engineName}: git.status did not expand nested untracked file ${nestedUntrackedRel}: ${JSON.stringify(statusEntries)}`
  )
  assert(
    !statusEntries.some((e) => e.path === `${nestedSubdir}/`),
    `${engineName}: git.status returned collapsed directory ${nestedSubdir}/ instead of individual file`
  )

  const stageRes = await callBrowserRuntime(page, 'git.stage', {
    worktree: workspaceId,
    filePath: nestedUntrackedRel
  })
  assert(stageRes?.ok === true, `${engineName}: git.stage failed: ${JSON.stringify(stageRes)}`)

  const commitMsg = `e2e golden commit ${engineName}`
  const commitRes = await callBrowserRuntime(page, 'git.commit', {
    worktree: workspaceId,
    message: commitMsg
  })
  assert(
    commitRes?.ok === true && commitRes.result?.success === true,
    `${engineName}: git.commit failed: ${JSON.stringify(commitRes)}`
  )

  const historyRes = await callBrowserRuntime(page, 'git.history', {
    worktree: workspaceId,
    limit: 10
  })
  assert(historyRes?.ok === true, `${engineName}: git.history failed: ${JSON.stringify(historyRes)}`)
  assert(
    Array.isArray(historyRes.result?.items) &&
      historyRes.result.items.some((item) =>
        String(item.subject || item.message || '').includes(commitMsg)
      ),
    `${engineName}: git.history missing new commit "${commitMsg}": ${JSON.stringify(historyRes.result)}`
  )

  const featureBranch = `e2e-feature-${engineName}`
  const createBranchRes = await callBrowserRuntime(page, 'git.createBranch', {
    worktree: workspaceId,
    name: featureBranch,
    checkout: false
  })
  assert(createBranchRes?.ok === true, `${engineName}: git.createBranch failed: ${JSON.stringify(createBranchRes)}`)

  const switchBranchRes = await callBrowserRuntime(page, 'git.switchBranch', {
    worktree: workspaceId,
    branch: featureBranch
  })
  assert(switchBranchRes?.ok === true, `${engineName}: git.switchBranch failed: ${JSON.stringify(switchBranchRes)}`)

  const branchCompareRes = await callBrowserRuntime(page, 'git.branchCompare', {
    worktree: workspaceId,
    baseRef: 'main',
    headRef: featureBranch
  })
  assert(branchCompareRes?.ok === true, `${engineName}: git.branchCompare failed: ${JSON.stringify(branchCompareRes)}`)
  assert(
    Array.isArray(branchCompareRes.result?.entries) &&
      branchCompareRes.result.entries.some((e) => e.path === nestedUntrackedRel),
    `${engineName}: git.branchCompare missing ${nestedUntrackedRel}: ${JSON.stringify(branchCompareRes.result)}`
  )

  // Return to base workspace branch so subsequent engine runs start cleanly.
  await callBrowserRuntime(page, 'git.switchBranch', {
    worktree: workspaceId,
    branch: 'e2e-branch'
  })
  console.log(`  [ok] ${engineName} Golden Path 5: Git status/stage/commit/history/createBranch/switchBranch/branchCompare`)

  // ---------------------------------------------------------------------------
  // Golden Path 6: PTY Lifecycle
  // ---------------------------------------------------------------------------
  const ptyCreateRes = await callBrowserRuntime(page, 'terminal.create', {
    worktree: workspaceId,
    cwd: workspacePath,
    shell: '/bin/sh',
    cols: 100,
    rows: 30,
    title: `e2e-pty-${engineName}`
  })
  assert(
    ptyCreateRes?.ok === true && typeof ptyCreateRes.result?.handle === 'string' && ptyCreateRes.result.handle.length > 0,
    `${engineName}: terminal.create failed: ${JSON.stringify(ptyCreateRes)}`
  )
  const ptyHandle = ptyCreateRes.result.handle
  try {
    const ptyWriteRes = await callBrowserRuntime(page, 'terminal.write', {
      handle: ptyHandle,
      data: 'echo HARPIA_E2E_PTY_OK\n'
    })
    assert(ptyWriteRes?.ok === true, `${engineName}: terminal.write failed: ${JSON.stringify(ptyWriteRes)}`)

    const ptyWaitRes = await callBrowserRuntime(page, 'terminal.wait', {
      handle: ptyHandle,
      pattern: 'HARPIA_E2E_PTY_OK',
      timeoutMs: 8_000
    })
    assert(
      ptyWaitRes?.ok === true &&
        (ptyWaitRes.result?.matched === true || String(ptyWaitRes.result?.tail || '').includes('HARPIA_E2E_PTY_OK')),
      `${engineName}: terminal.wait did not observe HARPIA_E2E_PTY_OK: ${JSON.stringify(ptyWaitRes)}`
    )
  } finally {
    const ptyKillRes = await callBrowserRuntime(page, 'terminal.kill', { handle: ptyHandle })
    assert(ptyKillRes?.ok === true, `${engineName}: terminal.kill failed: ${JSON.stringify(ptyKillRes)}`)
  }
  console.log(`  [ok] ${engineName} Golden Path 6: PTY create/write/wait/kill`)

  // ---------------------------------------------------------------------------
  // Golden Path 7: AI Memory CRUD & Maintenance
  // ---------------------------------------------------------------------------
  const memSlug = `e2e/golden-${engineName}`
  const memWriteRes = await callBrowserRuntime(page, 'aiMemory.writePage', {
    slug: memSlug,
    title: `E2E Golden Memory ${engineName}`,
    content: '# Golden Memory\nVerified in interactive production E2E.\n',
    projectId
  })
  assert(memWriteRes?.ok === true, `${engineName}: aiMemory.writePage failed: ${JSON.stringify(memWriteRes)}`)

  const memListRes = await callBrowserRuntime(page, 'aiMemory.listPages', {})
  assert(
    memListRes?.ok === true &&
      Array.isArray(memListRes.result) &&
      memListRes.result.some((p) => String(p.path || '').includes(`golden-${engineName}`)),
    `${engineName}: aiMemory.listPages missed ${memSlug}: ${JSON.stringify(memListRes)}`
  )

  const memReadRes = await callBrowserRuntime(page, 'aiMemory.readPage', { slug: memSlug })
  assert(
    memReadRes?.ok === true &&
      typeof memReadRes.result?.rawMarkdown === 'string' &&
      memReadRes.result.rawMarkdown.includes('Verified in interactive production E2E.'),
    `${engineName}: aiMemory.readPage missing rawMarkdown: ${JSON.stringify(memReadRes)}`
  )

  const memMaintRes = await callBrowserRuntime(page, 'aiMemory.runMaintenance', { action: 'lint' })
  assert(
    memMaintRes?.ok === true && memMaintRes.result?.ok === true,
    `${engineName}: aiMemory.runMaintenance failed: ${JSON.stringify(memMaintRes)}`
  )

  const memDeleteRes = await callBrowserRuntime(page, 'aiMemory.deletePage', { slug: memSlug })
  assert(
    memDeleteRes?.ok === true && memDeleteRes.result?.deleted === true,
    `${engineName}: aiMemory.deletePage failed: ${JSON.stringify(memDeleteRes)}`
  )

  const memListAfterDelete = await callBrowserRuntime(page, 'aiMemory.listPages', {})
  assert(
    memListAfterDelete?.ok === true &&
      Array.isArray(memListAfterDelete.result) &&
      !memListAfterDelete.result.some((p) => String(p.path || '').includes(`golden-${engineName}`)),
    `${engineName}: deleted AI memory page still present after deletePage: ${JSON.stringify(memListAfterDelete)}`
  )
  console.log(`  [ok] ${engineName} Golden Path 7: AI Memory write/list/read/maintenance/delete`)

  // ---------------------------------------------------------------------------
  // Golden Path 8: Automations CRUD & runNow
  // ---------------------------------------------------------------------------
  const autoCreateRes = await callBrowserRuntime(page, 'automation.create', {
    name: `E2E Auto ${engineName}`,
    prompt: 'Run quick health check',
    scheduleKind: 'interval',
    intervalSecs: 3600,
    workspaceId
  })
  assert(
    autoCreateRes?.ok === true && typeof autoCreateRes.result?.automation?.id === 'string' && autoCreateRes.result.automation.id.length > 0,
    `${engineName}: automation.create failed: ${JSON.stringify(autoCreateRes)}`
  )
  const autoId = autoCreateRes.result.automation.id

  const autoListRes = await callBrowserRuntime(page, 'automation.list', {})
  assert(
    autoListRes?.ok === true &&
      Array.isArray(autoListRes.result?.items) &&
      autoListRes.result.items.some((item) => item.automationId === autoId),
    `${engineName}: automation.list missing created automation ${autoId}: ${JSON.stringify(autoListRes)}`
  )

  const updatedAutoName = `E2E Auto Updated ${engineName}`
  const autoUpdateRes = await callBrowserRuntime(page, 'automation.update', {
    id: autoId,
    updates: { name: updatedAutoName, enabled: false }
  })
  assert(
    autoUpdateRes?.ok === true && autoUpdateRes.result?.automation?.name === updatedAutoName,
    `${engineName}: automation.update failed: ${JSON.stringify(autoUpdateRes)}`
  )

  const autoRunRes = await callBrowserRuntime(page, 'automation.runNow', { id: autoId })
  assert(
    autoRunRes?.ok === true && Boolean(autoRunRes.result?.run),
    `${engineName}: automation.runNow failed: ${JSON.stringify(autoRunRes)}`
  )

  const autoDeleteRes = await callBrowserRuntime(page, 'automation.delete', { id: autoId })
  assert(
    autoDeleteRes?.ok === true && autoDeleteRes.result?.deleted === true,
    `${engineName}: automation.delete failed: ${JSON.stringify(autoDeleteRes)}`
  )

  const autoListAfterDelete = await callBrowserRuntime(page, 'automation.list', {})
  assert(
    autoListAfterDelete?.ok === true &&
      Array.isArray(autoListAfterDelete.result?.items) &&
      !autoListAfterDelete.result.items.some((item) => item.automationId === autoId),
    `${engineName}: deleted automation ${autoId} still present in automation.list`
  )
  console.log(`  [ok] ${engineName} Golden Path 8: Automations create/list/update/runNow/delete`)
}

async function runBrowserSuite(engineName, browser, ctx) {
  const { baseUrl } = ctx
  console.log(`\n=== Running interactive E2E suite on ${engineName} ===`)
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()

  const pageErrors = []
  const consoleErrors = []

  const suiteT0 = Date.now()
  const since = () => `${((Date.now() - suiteT0) / 1000).toFixed(1)}s`
  const inflightWsRpcs = new Map()
  page.on('websocket', (ws) => {
    console.log(`  [ws ${since()}] opened ${ws.url()}`)
    ws.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return
      try {
        const msg = JSON.parse(payload)
        if (msg?.id && msg?.method) {
          inflightWsRpcs.set(msg.id, { method: msg.method, at: Date.now() })
        }
      } catch {}
    })
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return
      try {
        const msg = JSON.parse(payload)
        if (msg?.id) {
          inflightWsRpcs.delete(msg.id)
          if (msg?.error?.message?.includes('too many concurrent')) {
            const counts = {}
            for (const entry of inflightWsRpcs.values()) {
              counts[entry.method] = (counts[entry.method] || 0) + 1
            }
            console.error(`  [ws ${since()}] OVERLOADED! Inflight (${inflightWsRpcs.size}): ${JSON.stringify(counts)}`)
          }
        }
      } catch {}
    })
    ws.on('close', () => console.log(`  [ws ${since()}] closed ${ws.url()}`))
    ws.on('socketerror', (e) => console.log(`  [ws ${since()}] error ${e}`))
  })
  page.on('pageerror', (err) => {
    const msg = err.stack || err.message || String(err)
    console.error(`  [pageerror] ${msg}`)
    pageErrors.push(msg)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text()
      if (text.includes('favicon.ico')) return
      console.error(`  [console.error] ${text}`)
      consoleErrors.push(text)
    }
  })

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 })
  // Wait for the hydrated app shell to render interactive buttons (not just splash).
  await page.waitForFunction(() => document.querySelectorAll('button').length >= 10, {
    timeout: 25_000
  })
  await page.waitForTimeout(1500)
  await assertNoErrorBoundary(page, `${engineName}:initial-boot`)

  // Activate the seeded workspace in the sidebar if visible so Status Bar has an active workspace.
  const seededWsButton = page.locator('button, [role="button"], [role="treeitem"]', { hasText: /e2e-ws|e2e-branch|e2e-project/i }).first()
  if ((await seededWsButton.count()) > 0) {
    await seededWsButton.click({ force: true }).catch(() => {})
    await page.waitForTimeout(800)
    await assertNoErrorBoundary(page, `${engineName}:workspace-activated`)
  }

  const allButtons = await getVisibleButtons(page)
  console.log(`  [ok] ${engineName} booted with ${allButtons.length} visible buttons`)

  // 1. Status Bar controls (entire bottom 48px band, including Usage & account switchers).
  const statusBarButtons = allButtons.filter((b) => b.bottomDist <= 48)
  console.log(
    `  [info] Status Bar controls (${statusBarButtons.length}): ${statusBarButtons.map((b) => b.label || '(icon)').join(', ')}`
  )
  if (statusBarButtons.length === 0) {
    throw new Error(`Expected visible Status Bar controls, found 0. Sample buttons: ${JSON.stringify(allButtons.slice(0, 12))}`)
  }

  for (const btn of statusBarButtons) {
    await clickButtonByDomIndex(page, btn.index)
    await page.waitForTimeout(300)
    await assertNoErrorBoundary(page, `${engineName}:status-bar:${btn.label}`)

    // Probe any submenu triggers or account switchers opened inside the menu/popover.
    const menuTriggers = await page.evaluate(() => {
      const els = Array.from(
        document.querySelectorAll(
          '[role="menuitem"], [role="menuitemcheckbox"], [aria-haspopup="menu"], [data-radix-collection-item]'
        )
      )
      return els
        .map((el, idx) => {
          const r = el.getBoundingClientRect()
          return {
            idx,
            text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40),
            visible: r.width > 0 && r.height > 0,
            hasSub:
              el.getAttribute('aria-haspopup') === 'menu' ||
              /antigravity|claude|codex|account|usage/i.test(el.textContent || '')
          }
        })
        .filter((item) => item.visible && item.hasSub)
        .slice(0, 6)
    })

    for (const sub of menuTriggers) {
      await page.evaluate((idx) => {
        const els = document.querySelectorAll(
          '[role="menuitem"], [role="menuitemcheckbox"], [aria-haspopup="menu"], [data-radix-collection-item]'
        )
        const el = els[idx]
        if (el instanceof HTMLElement) {
          el.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
          el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
          el.click()
        }
      }, sub.idx)
      await page.waitForTimeout(250)
      await assertNoErrorBoundary(page, `${engineName}:status-bar-sub:${btn.label}:${sub.text}`)
    }

    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(150)
  }
  console.log(`  [ok] ${engineName} Status Bar controls & account/usage menus verified (${statusBarButtons.length} controls)`)

  // 2. Activity Bar icons (left rail x < 56, excluding bottom status bar and Hide rail toggle).
  const activityButtons = (await getVisibleButtons(page)).filter(
    (b) => b.left < 56 && b.width <= 52 && b.bottomDist > 48 && !/hide rail/i.test(b.label)
  )
  console.log(
    `  [info] Activity Bar controls (${activityButtons.length}): ${activityButtons.map((b) => b.label || '(icon)').join(', ')}`
  )
  if (activityButtons.length < 4) {
    throw new Error(`Expected >= 4 Activity Bar controls, found ${activityButtons.length}`)
  }

  let settingsBtnLabel = null
  for (const btn of activityButtons) {
    if (/settings/i.test(btn.label)) {
      settingsBtnLabel = btn.label
    }
    const target = btn.ariaLabel
      ? page.locator(`button[aria-label="${btn.ariaLabel.replaceAll('"', '\\"')}"]`).first()
      : btn.title
        ? page.locator(`button[title="${btn.title.replaceAll('"', '\\"')}"]`).first()
        : null
    if (target && (await target.count()) > 0) {
      await target.click({ force: true }).catch(() => {})
    } else {
      await clickButtonByDomIndex(page, btn.index)
    }
    await page.waitForTimeout(450)
    await assertNoErrorBoundary(page, `${engineName}:activity-bar:${btn.label}`)
  }
  console.log(`  [ok] ${engineName} Activity Bar views verified (${activityButtons.length} icons)`)

  // 3. Settings Hub: ensure Settings is open (do not toggle it closed if already active) and click every Settings section.
  const openedSettings = await page.evaluate(() => {
    const btn = document.querySelector('button[aria-label="Settings"], button[data-app-rail-item="settings"]')
    if (btn instanceof HTMLElement) {
      if (btn.getAttribute('aria-current') !== 'page') {
        btn.click()
      }
      return true
    }
    return false
  })
  if (!openedSettings) {
    await page.keyboard.press('Control+,')
  }
  await page.waitForTimeout(800)
  await assertNoErrorBoundary(page, `${engineName}:settings-open`)

  const settingsSections = await page.evaluate(() => {
    const firstAccordion = document.querySelector('button[aria-controls^="settings-hub-panel-"]')
    const navContainer =
      firstAccordion?.closest('aside') ||
      firstAccordion?.closest('nav') ||
      firstAccordion?.parentElement?.parentElement?.parentElement ||
      document.body
    const buttons = Array.from(navContainer.querySelectorAll('button'))
    const seen = new Set()
    const out = []
    for (const el of buttons) {
      const r = el.getBoundingClientRect()
      const label = (el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ')
      if (r.width === 0 || r.height === 0 || !label) continue
      const key = label.slice(0, 48)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ label: key, fullText: label, hasPanel: el.hasAttribute('aria-controls') })
    }
    return out
  })
  console.log(
    `  [info] Settings hubs/sections (${settingsSections.length}): ${settingsSections.slice(0, 15).map((s) => s.label).join(', ')}${settingsSections.length > 15 ? ' ...' : ''}`
  )
  if (settingsSections.length < 4) {
    throw new Error(`Expected >= 4 Settings sections when Settings is open, found ${settingsSections.length}`)
  }

  for (const sec of settingsSections.slice(0, 24)) {
    const childLabels = await page.evaluate((targetText) => {
      const firstAccordion = document.querySelector('button[aria-controls^="settings-hub-panel-"]')
      const navContainer =
        firstAccordion?.closest('aside') ||
        firstAccordion?.closest('nav') ||
        firstAccordion?.parentElement?.parentElement?.parentElement ||
        document.body
      const buttons = Array.from(navContainer.querySelectorAll('button'))
      const match = buttons.find((el) => {
        const text = (el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ')
        return text === targetText
      })
      if (!(match instanceof HTMLElement)) return []
      match.click()
      const panelId = match.getAttribute('aria-controls')
      if (!panelId) return []
      const panel = document.getElementById(panelId)
      if (!panel) return []
      return Array.from(panel.querySelectorAll('button'))
        .map((b) => (b.textContent || '').trim().replace(/\s+/g, ' '))
        .filter(Boolean)
    }, sec.fullText)
    await page.waitForTimeout(250)
    await assertNoErrorBoundary(page, `${engineName}:settings-hub:${sec.label}`)

    // Also click through child sections inside expanded accordion hubs.
    for (const childLabel of childLabels.slice(0, 6)) {
      await page.evaluate((label) => {
        const panels = Array.from(document.querySelectorAll('[id^="settings-hub-panel-"] button'))
        const match = panels.find((el) => (el.textContent || '').trim().replace(/\s+/g, ' ') === label)
        if (match instanceof HTMLElement) match.click()
      }, childLabel)
      await page.waitForTimeout(200)
      await assertNoErrorBoundary(page, `${engineName}:settings-child:${sec.label}:${childLabel}`)
    }
  }
  await page.keyboard.press('Escape')
  await page.waitForTimeout(250)
  console.log(`  [ok] ${engineName} Settings sections verified (${Math.min(settingsSections.length, 24)} sections)`)

  // Golden Path 1: Explicit Settings verification (Managed Sudo, MCP Servers, Secrets & Vault).
  await verifySettingsGoldenPaths(page, engineName)

  // 4. Core Modals: Command Palette (Golden Path 2) + New Workspace modal.
  await verifyCommandPaletteGoldenPaths(page, engineName)

  // Return to Workspaces view and trigger New Workspace modal if button present.
  const workspacesBtn = page.locator('button[aria-label*="Workspace" i], button[title*="Workspace" i]').first()
  if ((await workspacesBtn.count()) > 0) {
    await workspacesBtn.click({ force: true }).catch(() => {})
    await page.waitForTimeout(350)
  }
  const newWsBtn = page.locator('button', { hasText: /New workspace|Create worktree|Add project/i }).first()
  if ((await newWsBtn.count()) > 0) {
    await newWsBtn.click({ force: true }).catch(() => {})
    await page.waitForTimeout(450)
    await assertNoErrorBoundary(page, `${engineName}:new-workspace-modal`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
  }
  console.log(`  [ok] ${engineName} core modals verified`)

  // Golden Paths 3-8: Files/Binary/Upload, Quick Open & Search, Git, PTY, AI Memory, Automations.
  await verifyRuntimeGoldenPaths(page, engineName, ctx)
  await assertNoErrorBoundary(page, `${engineName}:post-golden-paths`)

  // 5. Fallback proxy telemetry check.
  const fallbackCalls = await page.evaluate(() => {
    const win = window
    return Array.isArray(win.__HARPIA_FALLBACK_CALLS__) ? win.__HARPIA_FALLBACK_CALLS__ : []
  })
  const nonBenignFallbacks = fallbackCalls.filter((c) => !c.benign)
  const uniqueNonBenign = Array.from(new Set(nonBenignFallbacks.map((c) => c.path)))
  console.log(
    `  [info] ${engineName} fallback calls: total=${fallbackCalls.length}, unique non-benign=${uniqueNonBenign.length}` +
      (uniqueNonBenign.length > 0 ? ` [${uniqueNonBenign.join(', ')}]` : '')
  )

  await context.close()

  if (pageErrors.length > 0 || consoleErrors.length > 0) {
    const details = [
      pageErrors.length > 0 ? `Page errors (${pageErrors.length}):\n  - ${pageErrors.join('\n  - ')}` : '',
      consoleErrors.length > 0 ? `Console errors (${consoleErrors.length}):\n  - ${consoleErrors.join('\n  - ')}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    throw new Error(`${engineName} E2E failed with runtime errors:\n${details}`)
  }
  console.log(`  [PASS] ${engineName}: 0 pageErrors, 0 consoleErrors, 0 Error Boundaries`)
}

async function main() {
  if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
    throw new Error(`Production web bundle missing at ${WEB_DIST}. Run \`pnpm build:web\` first.`)
  }

  const harpiaBin = findHarpiaBinary()
  const playwright = loadPlaywright()
  const chromiumExe = findChromiumExecutable(playwright)
  if (!chromiumExe) {
    throw new Error('No Chromium/Brave executable found for Playwright E2E.')
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harpia-e2e-'))
  const dataDir = path.join(tmpRoot, 'data')
  const repoDir = path.join(tmpRoot, 'e2e-project')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })

  // Create a real git repository with nested source and real binary PNG fixtures.
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'e2e@harpia.local'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Harpia E2E'], { cwd: repoDir, stdio: 'ignore' })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Harpia E2E Repo\n')
  fs.mkdirSync(path.join(repoDir, 'src/nested'), { recursive: true })
  fs.writeFileSync(
    path.join(repoDir, 'src/nested/hello.ts'),
    "export const GREETING = 'HARPIA_E2E_SEARCH_NEEDLE_2026'\n"
  )
  fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'assets/pixel.png'), Buffer.from(SAMPLE_PNG_BASE64, 'base64'))
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'ignore' })

  const server = spawn(
    harpiaBin,
    ['serve', '--host', '127.0.0.1', '--port', '0', '--web-dir', WEB_DIST],
    {
      env: {
        ...process.env,
        HARPIA_HOME: dataDir,
        HARPIA_CHANNEL: 'dev',
        HARPIA_INSTANCE_DIR: dataDir,
        HARPIA_DEV_INSTANCE_DIR: dataDir,
        XDG_DATA_HOME: dataDir
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      let stdoutBuf = ''
      let stderrBuf = ''
      const timer = setTimeout(
        () => reject(new Error(`harpia serve startup timeout.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`)),
        15_000
      )
      server.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8')
        const match = stdoutBuf.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
        if (match) {
          clearTimeout(timer)
          resolve(match[1])
        }
      })
      server.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8')
      })
      server.on('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`harpia serve exited early (${code}).\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`))
      })
    })
    console.log(`[e2e] harpia serve ready at ${baseUrl}`)

    // Seed a real project + workspace so the app boots into an active workspace with Status Bar.
    const addedProject = await rpcCall(baseUrl, 'project.add', {
      rootPath: repoDir,
      name: 'e2e-project',
      icon: null,
      groupName: null
    })
    const projectId = addedProject?.id ?? addedProject?.project?.id
    let workspaceId = null
    let workspacePath = null
    if (projectId) {
      const createdWs = await rpcCall(baseUrl, 'workspace.create', {
        projectId,
        name: 'e2e-ws',
        branch: 'e2e-branch',
        baseBranch: 'main'
      }).catch((e) => {
        console.log(`[e2e] workspace.create note: ${e.message}`)
        return null
      })
      workspaceId = createdWs?.id ?? createdWs?.workspace?.id ?? null
      workspacePath = createdWs?.path ?? createdWs?.workspace?.path ?? null
    }
    if (!workspaceId || !workspacePath) {
      const allWorkspaces = await rpcCall(baseUrl, 'workspace.list', {})
      const firstWs = Array.isArray(allWorkspaces) ? allWorkspaces[0] : null
      workspaceId = workspaceId ?? firstWs?.id ?? null
      workspacePath = workspacePath ?? firstWs?.path ?? null
    }
    assert(workspaceId && workspacePath, 'Failed to seed an active workspace for E2E golden paths')

    const suiteCtx = { baseUrl, projectId, workspaceId, workspacePath }

    const chromiumBrowser = await playwright.chromium.launch({
      executablePath: chromiumExe,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu']
    })
    try {
      await runBrowserSuite('chromium', chromiumBrowser, suiteCtx)
    } finally {
      await chromiumBrowser.close()
    }

    if (findWebKitAvailable(playwright)) {
      const webkitBrowser = await playwright.webkit.launch({ headless: true })
      try {
        await runBrowserSuite('webkit', webkitBrowser, suiteCtx)
      } finally {
        await webkitBrowser.close()
      }
    } else {
      console.log('\n[info] Playwright WebKit binary not installed on host; Chromium suite passed.')
    }
  } finally {
    server.kill('SIGTERM')
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('\n[E2E FAILED]', err)
  process.exit(1)
})
