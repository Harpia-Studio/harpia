#!/usr/bin/env node
/**
 * Harpia Studio Brand-as-Code asset generator.
 *
 * Compiles all brand SVGs, favicons, desktop app icons (prod / preview / dev),
 * and the GitHub README banner deterministically from `packages/brand/src/*`.
 *
 * Usage:
 *   node scripts/generate-brand.mjs            # Generate SVGs + raster PNG/ICO icons
 *   node scripts/generate-brand.mjs --svg-only # Generate deterministic SVGs only
 *   node scripts/generate-brand.mjs --check    # Verify checked-in SVGs match code (CI)
 *   node scripts/generate-brand.mjs --ascii    # Print ANSI Truecolor CLI mark
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  renderAppIconSvg,
  renderBannerSvg,
  renderFaviconSvg,
  renderLockupSvg,
  renderMarkSvg,
  renderOgCardSvg,
  renderTerminalMark,
  renderWordmarkSvg,
} from '../packages/brand/src/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

const args = new Set(process.argv.slice(2))
const CHECK_MODE = args.has('--check')
const SVG_ONLY = args.has('--svg-only')
const ASCII_MODE = args.has('--ascii')

if (ASCII_MODE) {
  console.log(renderTerminalMark({ width: 38, color: true }))
  process.exit(0)
}

const SVG_OUTPUTS = [
  ['assets/brand/harpia-mark-dark.svg', renderMarkSvg({ theme: 'dark', title: 'Harpia Studio' })],
  ['assets/brand/harpia-mark-light.svg', renderMarkSvg({ theme: 'light', title: 'Harpia Studio' })],
  [
    'assets/brand/harpia-mark-transparent.svg',
    renderMarkSvg({ theme: 'transparent', title: 'Harpia Studio' }),
  ],
  [
    'assets/brand/harpia-mark-mono-light.svg',
    renderMarkSvg({ theme: 'mono-light', title: 'Harpia Studio' }),
  ],
  [
    'assets/brand/harpia-mark-mono-dark.svg',
    renderMarkSvg({ theme: 'mono-dark', title: 'Harpia Studio' }),
  ],
  ['assets/brand/harpia-mark-accent.svg', renderMarkSvg({ theme: 'accent', title: 'Harpia Studio' })],
  [
    'assets/brand/harpia-mark-blueprint.svg',
    renderMarkSvg({ theme: 'dark', blueprint: true, title: 'Harpia Studio Blueprint' }),
  ],
  ['assets/brand/harpia-wordmark-dark.svg', renderWordmarkSvg({ theme: 'dark' })],
  ['assets/brand/harpia-wordmark-light.svg', renderWordmarkSvg({ theme: 'light' })],
  ['assets/brand/harpia-lockup-dark.svg', renderLockupSvg({ theme: 'dark' })],
  ['assets/brand/harpia-lockup-light.svg', renderLockupSvg({ theme: 'light' })],
  ['assets/brand/harpia-banner.svg', renderBannerSvg({ theme: 'dark' })],
  ['assets/brand/harpia-og.svg', renderOgCardSvg()],
  ['assets/brand/harpia-icon-prod.svg', renderAppIconSvg({ channel: 'prod' })],
  ['assets/brand/harpia-icon-preview.svg', renderAppIconSvg({ channel: 'preview' })],
  ['assets/brand/harpia-icon-dev.svg', renderAppIconSvg({ channel: 'dev' })],
  ['assets/brand/harpia-icon-light.svg', renderMarkSvg({ theme: 'light', cornerRadius: 210, title: 'Harpia Light' })],
  [
    'assets/brand/harpia-icon-blueprint.svg',
    renderMarkSvg({ theme: 'dark', blueprint: true, cornerRadius: 210, title: 'Harpia Blueprint' }),
  ],
  ['packages/studio-ui/resources/logo.svg', renderFaviconSvg('prod')],
  ['packages/studio-ui/resources/logo-prod.svg', renderFaviconSvg('prod')],
  ['packages/studio-ui/resources/logo-preview.svg', renderFaviconSvg('preview')],
  ['packages/studio-ui/resources/logo-dev.svg', renderFaviconSvg('dev')],
  ['apps/web/public/favicon.svg', renderFaviconSvg('prod')],
  ['apps/web/public/favicon-preview.svg', renderFaviconSvg('preview')],
  ['apps/web/public/favicon-dev.svg', renderFaviconSvg('dev')],
  ['apps/desktop/public/favicon.svg', renderFaviconSvg('prod')],
  ['apps/desktop/public/favicon-preview.svg', renderFaviconSvg('preview')],
  ['apps/desktop/public/favicon-dev.svg', renderFaviconSvg('dev')],
]

let staleCount = 0

for (const [relPath, content] of SVG_OUTPUTS) {
  const absPath = resolve(ROOT, relPath)
  if (CHECK_MODE) {
    let existing = ''
    try {
      existing = readFileSync(absPath, 'utf8')
    } catch {
      console.error(`MISSING: ${relPath}`)
      staleCount += 1
      continue
    }
    if (existing !== content) {
      console.error(`STALE:   ${relPath}`)
      staleCount += 1
    }
  } else {
    mkdirSync(dirname(absPath), { recursive: true })
    writeFileSync(absPath, content, 'utf8')
    console.log(`svg  ${relPath} (${Buffer.byteLength(content, 'utf8')} B)`)
  }
}

if (CHECK_MODE) {
  if (staleCount > 0) {
    console.error(`\nBrand check failed: ${staleCount} SVG asset(s) out of date. Run: pnpm brand:build`)
    process.exit(1)
  }
  console.log(`Brand check passed: all ${SVG_OUTPUTS.length} generated SVG assets match code.`)
  process.exit(0)
}

if (SVG_ONLY) {
  process.exit(0)
}

function hasMagick() {
  const res = spawnSync('magick', ['-version'], { stdio: 'ignore' })
  return res.status === 0
}

if (!hasMagick()) {
  console.warn(
    'WARN: ImageMagick (`magick`) not found on PATH; skipped PNG/ICO rasterization. SVGs are up to date.',
  )
  process.exit(0)
}

function rasterizePng(svgRelPath, outRelPath, width, height = width) {
  const src = resolve(ROOT, svgRelPath)
  const dst = resolve(ROOT, outRelPath)
  mkdirSync(dirname(dst), { recursive: true })
  // Render at 2x density and filter down with Lanczos for crisp antialiased edges
  execFileSync('magick', [
    '-background',
    'none',
    '-density',
    '288',
    src,
    '-resize',
    `${width}x${height}!`,
    '-strip',
    `PNG32:${dst}`,
  ])
  console.log(`png  ${outRelPath} (${width}x${height})`)
}

function rasterizeIco(svgRelPath, outRelPath) {
  const src = resolve(ROOT, svgRelPath)
  const dst = resolve(ROOT, outRelPath)
  mkdirSync(dirname(dst), { recursive: true })
  execFileSync('magick', [
    '-background',
    'none',
    '-density',
    '288',
    src,
    '-define',
    'icon:auto-resize=256,128,64,48,32,24,16',
    dst,
  ])
  console.log(`ico  ${outRelPath}`)
}

// Desktop Tauri channel icon packs (prod / preview / dev)
for (const channel of ['prod', 'preview', 'dev']) {
  const svgSrc = `assets/brand/harpia-icon-${channel}.svg`
  const dir = `apps/desktop/src-tauri/icons/${channel}`
  rasterizePng(svgSrc, `${dir}/32x32.png`, 32)
  rasterizePng(svgSrc, `${dir}/128x128.png`, 128)
  rasterizePng(svgSrc, `${dir}/128x128@2x.png`, 256)
  rasterizePng(svgSrc, `${dir}/icon.png`, 512)
  rasterizeIco(svgSrc, `${dir}/icon.ico`)
}

// Studio UI rounded app icons (replaces legacy placeholder & whale presets)
rasterizePng('packages/studio-ui/resources/logo.svg', 'packages/studio-ui/resources/icon.png', 512)

function rasterizeWebp(svgRelPath, outRelPath, size) {
  const src = resolve(ROOT, svgRelPath)
  const dst = resolve(ROOT, outRelPath)
  mkdirSync(dirname(dst), { recursive: true })
  execFileSync('magick', [
    '-background',
    'none',
    '-density',
    '288',
    src,
    '-resize',
    `${size}x${size}!`,
    '-strip',
    '-quality',
    '92',
    dst,
  ])
  console.log(`webp ${outRelPath} (${size}x${size})`)
}

rasterizeWebp(
  'assets/brand/harpia-icon-light.svg',
  'packages/studio-ui/src/renderer/src/assets/app-icons/orca-watercolor-preview.webp',
  256,
)
rasterizeWebp(
  'assets/brand/harpia-icon-blueprint.svg',
  'packages/studio-ui/src/renderer/src/assets/app-icons/orca-blue-preview.webp',
  256,
)

// GitHub README hero banner PNG (rasterized from pure vector code)
rasterizePng('assets/brand/harpia-banner.svg', 'assets/harpia-banner.png', 1280, 360)

console.log('\nBrand-as-Code build complete.')
