/**
 * Deterministic Brand-as-Code SVG compilers for Harpia Studio.
 *
 * Generates every brand artifact from the single mathematical geometry source:
 *  - Mark SVGs (dark, light, transparent, mono-light, mono-dark, accent)
 *  - Blueprint construction-grid SVG (symmetry axis, bounding frame, anchor nodes)
 *  - App icons per release channel (prod, preview, dev) with pure-vector badges
 *  - Crisp browser favicon SVG
 *  - Pure-vector HARPIA wordmark & horizontal lockups
 *  - GitHub README hero banner (1600 x 440) and Open Graph social card (1200 x 630)
 */

import { fmt, polyPoints } from './dsl.ts'
import {
  ALL_MARK_VERTICES,
  EYE_SPEC,
  MARK_BOUNDS,
  MARK_SHAPES,
  SILHOUETTE_BACKING,
  type MarkShape,
} from './mark.ts'
import {
  ARTBOARD,
  BRAND_COLORS,
  CHANNEL_BADGES,
  MARK_PALETTES,
  type BrandChannel,
  type BrandTheme,
  type MarkPalette,
} from './tokens.ts'
import { HARPIA_WORDMARK, layoutVectorText, renderVectorTextGroup } from './wordmark.ts'

export interface RenderMarkOptions {
  readonly theme?: BrandTheme
  /** Explicit pixel width/height attributes; omit for responsive viewBox-only SVG */
  readonly size?: number
  /** Corner radius in 1000-unit artboard space when background is painted (e.g. 220 for squircle-like icon) */
  readonly cornerRadius?: number
  /** Draw construction grid, symmetry axis, eye circles, and anchor vertices */
  readonly blueprint?: boolean
  /** Override backing outline visibility */
  readonly backing?: boolean
  /** Accessible SVG `<title>` */
  readonly title?: string
}

export interface RenderAppIconOptions {
  readonly channel?: BrandChannel
  readonly size?: number
  /**
   * Plate corner radius in 1000-unit artboard space.
   * Defaults to 192 (macOS/Ubuntu squircle proportion inside the safe-zone inset).
   */
  readonly cornerRadius?: number
  /** Outer transparent safe-zone inset around the squircle plate (default 76). */
  readonly inset?: number
}

function shapeFill(shape: MarkShape, palette: MarkPalette): { fill: string; opacity?: number } {
  if (shape.role === 'secondary') {
    return { fill: palette.secondary, opacity: palette.secondaryOpacity }
  }
  if (shape.role === 'accent') {
    return { fill: palette.accent }
  }
  return { fill: palette.primary }
}

/** Render the inner `<g>` layer of the Harpia mark in 1000x1000 artboard coordinates. */
export function renderMarkGroup(
  palette: MarkPalette,
  options?: { readonly includeBacking?: boolean; readonly id?: string },
): string {
  const includeBacking = options?.includeBacking ?? palette.backing !== null
  const backingColor = palette.backing ?? BRAND_COLORS.charcoal
  const idAttr = options?.id ? ` id="${options.id}"` : ''
  const lines: string[] = [`<g${idAttr}>`]

  if (includeBacking) {
    lines.push(
      `  <polygon id="harpia-backing" points="${polyPoints(SILHOUETTE_BACKING)}" fill="${backingColor}"/>`,
    )
  }

  lines.push('  <g id="harpia-facets">')
  for (const shape of MARK_SHAPES) {
    const { fill, opacity } = shapeFill(shape, palette)
    const opAttr = opacity !== undefined ? ` fill-opacity="${fmt(opacity)}"` : ''
    if (shape.kind === 'polygon') {
      lines.push(`    <polygon id="${shape.id}" points="${polyPoints(shape.points)}" fill="${fill}"${opAttr}/>`)
    } else {
      const rule = shape.fillRule ? ` fill-rule="${shape.fillRule}"` : ''
      lines.push(`    <path id="${shape.id}" d="${shape.d}" fill="${fill}"${rule}${opAttr}/>`)
    }
  }
  lines.push('  </g>')
  lines.push('</g>')
  return lines.join('\n')
}

function renderBlueprintOverlay(): string {
  const g = BRAND_COLORS.blueprintGuide
  const o = BRAND_COLORS.rustOrange
  const lines: string[] = ['<g id="harpia-blueprint-guides" pointer-events="none">']

  // 50-unit construction grid
  lines.push(`  <g stroke="${g}" stroke-opacity="0.14" stroke-width="1">`)
  for (let p = 50; p < ARTBOARD.size; p += 50) {
    lines.push(`    <line x1="${p}" y1="0" x2="${p}" y2="${ARTBOARD.size}"/>`)
    lines.push(`    <line x1="0" y1="${p}" x2="${ARTBOARD.size}" y2="${p}"/>`)
  }
  lines.push('  </g>')

  // Exact bounding box frame
  lines.push(
    `  <rect x="${fmt(MARK_BOUNDS.minX)}" y="${fmt(MARK_BOUNDS.minY)}" width="${fmt(MARK_BOUNDS.width)}" height="${fmt(MARK_BOUNDS.height)}" fill="none" stroke="${g}" stroke-opacity="0.55" stroke-width="2" stroke-dasharray="10 8"/>`,
  )

  // Vertical symmetry axis (x = 500)
  lines.push(
    `  <line x1="${ARTBOARD.axisX}" y1="30" x2="${ARTBOARD.axisX}" y2="970" stroke="${o}" stroke-opacity="0.85" stroke-width="2.5" stroke-dasharray="14 8"/>`,
  )

  // Analytical eye construction circles (left & mirrored right)
  for (const cx of [EYE_SPEC.centerX, 2 * ARTBOARD.axisX - EYE_SPEC.centerX]) {
    lines.push(
      `  <circle cx="${fmt(cx)}" cy="${fmt(EYE_SPEC.centerY)}" r="${fmt(EYE_SPEC.outerRadius)}" fill="none" stroke="${g}" stroke-opacity="0.7" stroke-width="1.5" stroke-dasharray="5 4"/>`,
    )
    lines.push(
      `  <circle cx="${fmt(cx)}" cy="${fmt(EYE_SPEC.centerY)}" r="${fmt(EYE_SPEC.innerRadius)}" fill="none" stroke="${g}" stroke-opacity="0.5" stroke-width="1.2"/>`,
    )
  }

  // Wireframe edges over every facet
  lines.push(`  <g fill="none" stroke="${g}" stroke-opacity="0.45" stroke-width="1.4">`)
  for (const shape of MARK_SHAPES) {
    if (shape.kind === 'polygon') {
      lines.push(`    <polygon points="${polyPoints(shape.points)}"/>`)
    } else {
      lines.push(`    <path d="${shape.d}"/>`)
    }
  }
  lines.push('  </g>')

  // Deduplicated anchor nodes
  const seen = new Set<string>()
  lines.push(`  <g fill="${o}" stroke="${BRAND_COLORS.charcoal}" stroke-width="1.5">`)
  for (const [x, y] of ALL_MARK_VERTICES) {
    const key = `${fmt(x)},${fmt(y)}`
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(`    <circle cx="${fmt(x)}" cy="${fmt(y)}" r="3.6"/>`)
  }
  lines.push('  </g>')

  lines.push('</g>')
  return lines.join('\n')
}

/** Render the standalone Harpia Eagle mark SVG. */
export function renderMarkSvg(options: RenderMarkOptions = {}): string {
  const theme = options.theme ?? 'dark'
  const palette = MARK_PALETTES[theme]
  const sizeAttr =
    options.size !== undefined ? ` width="${options.size}" height="${options.size}"` : ''
  const rxAttr =
    options.cornerRadius && options.cornerRadius > 0
      ? ` rx="${fmt(options.cornerRadius)}" ry="${fmt(options.cornerRadius)}"`
      : ''

  const effectivePalette: MarkPalette = options.blueprint
    ? {
        ...palette,
        background: BRAND_COLORS.charcoal,
        primary: '#FFFFFF',
        secondary: '#A2AAB6',
        accent: BRAND_COLORS.rustOrange,
      }
    : palette

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ARTBOARD.size} ${ARTBOARD.size}"${sizeAttr} fill="none">`,
  ]
  if (options.title) {
    lines.push(`  <title>${escapeXml(options.title)}</title>`)
  }
  if (effectivePalette.background) {
    lines.push(
      `  <rect width="${ARTBOARD.size}" height="${ARTBOARD.size}"${rxAttr} fill="${effectivePalette.background}"/>`,
    )
  }

  if (options.blueprint) {
    lines.push('  <g opacity="0.24">')
    lines.push(indent(renderMarkGroup(effectivePalette, { includeBacking: false }), 4))
    lines.push('  </g>')
    lines.push(indent(renderBlueprintOverlay(), 2))
  } else {
    lines.push(
      indent(
        renderMarkGroup(effectivePalette, {
          includeBacking: options.backing ?? effectivePalette.backing !== null,
          id: 'harpia-mark',
        }),
        2,
      ),
    )
  }

  lines.push('</svg>')
  return `${lines.join('\n')}\n`
}

/**
 * Render the OS desktop/mobile dock app icon SVG for a release channel.
 *
 * Uses a continuous macOS/Linux squircle silhouette with transparent outer
 * breathing room, subtle studio gradient dome, specular bevel rim, and gentle
 * inner elevation so the Harpia mark feels sculpted rather than a flat square.
 */
export function renderAppIconSvg(options: RenderAppIconOptions = {}): string {
  const channel = options.channel ?? 'prod'
  const sizeAttr =
    options.size !== undefined ? ` width="${options.size}" height="${options.size}"` : ''
  const inset = options.inset ?? 76
  const plateSize = ARTBOARD.size - inset * 2
  const rx = options.cornerRadius ?? 192
  const palette = MARK_PALETTES.dark

  // Optically center the eagle boldly inside the squircle plate
  const markScale = 0.78
  const markX = (ARTBOARD.size - ARTBOARD.size * markScale) / 2
  const markY = (ARTBOARD.size - ARTBOARD.size * markScale) / 2 - 4

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ARTBOARD.size} ${ARTBOARD.size}"${sizeAttr} fill="none">`,
    `  <title>Harpia Studio (${channel})</title>`,
    '  <defs>',
    // Outer metallic bevel ring gradient (objectBoundingBox percentages work in ALL SVG renderers including ImageMagick)
    '    <linearGradient id="harpia-rim-grad" x1="0%" y1="0%" x2="0%" y2="100%">',
    '      <stop offset="0%" stop-color="#768094"/>',
    '      <stop offset="25%" stop-color="#3E4452"/>',
    '      <stop offset="70%" stop-color="#191C22"/>',
    '      <stop offset="100%" stop-color="#050608"/>',
    '    </linearGradient>',
    // Sculpted obsidian dome gradient matching native macOS/Ubuntu dark glass icons
    '    <linearGradient id="harpia-plate-bg" x1="0%" y1="0%" x2="0%" y2="100%">',
    '      <stop offset="0%" stop-color="#383F4C"/>',
    '      <stop offset="35%" stop-color="#1B1F27"/>',
    '      <stop offset="75%" stop-color="#0E1015"/>',
    '      <stop offset="100%" stop-color="#050608"/>',
    '    </linearGradient>',
    // Subtle overhead studio spotlight behind the eagle crown
    '    <radialGradient id="harpia-plate-sheen" cx="50%" cy="18%" r="60%">',
    '      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.16"/>',
    '      <stop offset="55%" stop-color="#FFFFFF" stop-opacity="0.02"/>',
    '      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>',
    '    </radialGradient>',
    '  </defs>',
    // Soft ambient drop shadow beneath the squircle
    `  <rect x="${fmt(inset)}" y="${fmt(inset + 20)}" width="${fmt(plateSize)}" height="${fmt(plateSize)}" rx="${fmt(rx)}" fill="#000000" fill-opacity="0.34"/>`,
    `  <rect x="${fmt(inset)}" y="${fmt(inset + 10)}" width="${fmt(plateSize)}" height="${fmt(plateSize)}" rx="${fmt(rx)}" fill="#000000" fill-opacity="0.26"/>`,
    // Outer metallic bevel shell
    `  <rect x="${fmt(inset)}" y="${fmt(inset)}" width="${fmt(plateSize)}" height="${fmt(plateSize)}" rx="${fmt(rx)}" fill="url(#harpia-rim-grad)"/>`,
    // Inner sculpted obsidian squircle plate inset by 11px to reveal the crisp metallic rim
    `  <rect x="${fmt(inset + 11)}" y="${fmt(inset + 11)}" width="${fmt(plateSize - 22)}" height="${fmt(plateSize - 22)}" rx="${fmt(Math.max(0, rx - 9))}" fill="url(#harpia-plate-bg)"/>`,
    `  <rect x="${fmt(inset + 11)}" y="${fmt(inset + 11)}" width="${fmt(plateSize - 22)}" height="${fmt(plateSize - 22)}" rx="${fmt(Math.max(0, rx - 9))}" fill="url(#harpia-plate-sheen)"/>`,
    // Soft elevation shadow directly behind the Harpia mark
    `  <g transform="translate(${fmt(markX)}, ${fmt(markY + 14)}) scale(${fmt(markScale)})" opacity="0.55">`,
    `    <polygon points="${polyPoints(SILHOUETTE_BACKING)}" fill="#000000"/>`,
    '  </g>',
    // Crisp Harpia Eagle mark
    `  <g transform="translate(${fmt(markX)}, ${fmt(markY)}) scale(${fmt(markScale)})">`,
    indent(renderMarkGroup(palette, { includeBacking: false, id: 'harpia-mark' }), 4),
    '  </g>',
  ]

  if (channel !== 'prod') {
    const badge = CHANNEL_BADGES[channel]
    const badgeLayout = layoutVectorText(badge.label, 1.15)
    const badgeW = 390
    const badgeH = 188
    const badgeX = 508
    const badgeY = 708
    const badgeRx = 48
    const labelScale = Math.min((badgeW - 88) / badgeLayout.width, (badgeH - 76) / badgeLayout.height)
    const labelW = badgeLayout.width * labelScale
    const labelH = badgeLayout.height * labelScale
    const labelX = badgeX + (badgeW - labelW) / 2
    const labelY = badgeY + (badgeH - labelH) / 2

    lines.push('  <g id="channel-badge">')
    lines.push(
      `    <rect x="${badgeX - 12}" y="${badgeY - 12}" width="${badgeW + 24}" height="${badgeH + 24}" rx="${badgeRx + 10}" fill="#080A0D"/>`,
    )
    lines.push(
      `    <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="${badgeRx}" fill="${badge.fill}"/>`,
    )
    lines.push(
      `    <rect x="${badgeX + 3}" y="${badgeY + 3}" width="${badgeW - 6}" height="${badgeH - 6}" rx="${badgeRx - 3}" fill="none" stroke="#FFFFFF" stroke-opacity="0.22" stroke-width="6"/>`,
    )
    lines.push(
      indent(
        renderVectorTextGroup(badgeLayout, badge.ink, {
          x: labelX,
          y: labelY,
          scale: labelScale,
          id: 'channel-badge-label',
        }),
        4,
      ),
    )
    lines.push('  </g>')
  }

  lines.push('</svg>')
  return `${lines.join('\n')}\n`
}

/**
 * Render a frameless transparent SVG logo for direct in-app embedding (titlebar,
 * landing screen, onboarding, settings) with tight optical crop and zero card
 * background so the app surface itself acts as the canvas.
 */
export function renderInAppLogoSvg(channel: BrandChannel = 'prod'): string {
  const palette = MARK_PALETTES.transparent
  // Tight balanced square viewBox framing the die-cut silhouette cleanly
  const vbX = 90
  const vbY = 76
  const vbSize = 820
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbSize} ${vbSize}" fill="none">`,
    `  <title>Harpia Studio (${channel})</title>`,
    indent(renderMarkGroup(palette, { includeBacking: true, id: 'harpia-mark' }), 2),
  ]

  if (channel !== 'prod') {
    const badge = CHANNEL_BADGES[channel]
    const badgeLayout = layoutVectorText(badge.label, 1.1)
    const badgeW = 330
    const badgeH = 158
    const badgeX = 560
    const badgeY = 720
    const badgeRx = 38
    const labelScale = Math.min((badgeW - 72) / badgeLayout.width, (badgeH - 64) / badgeLayout.height)
    const labelW = badgeLayout.width * labelScale
    const labelH = badgeLayout.height * labelScale
    const labelX = badgeX + (badgeW - labelW) / 2
    const labelY = badgeY + (badgeH - labelH) / 2

    lines.push('  <g id="channel-badge">')
    lines.push(
      `    <rect x="${badgeX - 14}" y="${badgeY - 14}" width="${badgeW + 28}" height="${badgeH + 28}" rx="${badgeRx + 10}" fill="${BRAND_COLORS.charcoal}"/>`,
    )
    lines.push(
      `    <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="${badgeRx}" fill="${badge.fill}"/>`,
    )
    lines.push(
      indent(
        renderVectorTextGroup(badgeLayout, badge.ink, {
          x: labelX,
          y: labelY,
          scale: labelScale,
          id: 'channel-badge-label',
        }),
        4,
      ),
    )
    lines.push('  </g>')
  }

  lines.push('</svg>')
  return `${lines.join('\n')}\n`
}

/** Render a crisp browser tab favicon SVG for any release channel. */
export function renderFaviconSvg(channel: BrandChannel = 'prod'): string {
  return renderAppIconSvg({
    channel,
    inset: 36,
    cornerRadius: 210,
  })
}

/** Render the standalone pure-vector HARPIA wordmark SVG. */
export function renderWordmarkSvg(options: { readonly theme?: 'dark' | 'light'; readonly padding?: number } = {}): string {
  const theme = options.theme ?? 'dark'
  const pad = options.padding ?? 24
  const fill = theme === 'dark' ? BRAND_COLORS.white : BRAND_COLORS.charcoal
  const width = Math.ceil(HARPIA_WORDMARK.width + pad * 2)
  const height = Math.ceil(HARPIA_WORDMARK.height + pad * 2)

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" fill="none">`,
    '  <title>HARPIA</title>',
    indent(renderVectorTextGroup(HARPIA_WORDMARK, fill, { x: pad, y: pad, id: 'harpia-wordmark' }), 2),
    '</svg>',
    '',
  ].join('\n')
}

/** Render the horizontal Harpia lockup (mark + HARPIA wordmark). */
export function renderLockupSvg(options: { readonly theme?: 'dark' | 'light'; readonly background?: boolean } = {}): string {
  const theme = options.theme ?? 'dark'
  const includeBg = options.background ?? false
  const palette = theme === 'dark' ? MARK_PALETTES.dark : MARK_PALETTES.light
  const width = 1040
  const height = 280
  const markScale = 0.255
  const markX = 16
  const markY = 12
  const textScale = 1.06
  const textX = 296
  const textY = (height - HARPIA_WORDMARK.height * textScale) / 2

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" fill="none">`,
    '  <title>Harpia Studio</title>',
  ]
  if (includeBg && palette.background) {
    lines.push(`  <rect width="${width}" height="${height}" fill="${palette.background}"/>`)
  }
  lines.push(`  <g transform="translate(${markX}, ${markY}) scale(${markScale})">`)
  lines.push(indent(renderMarkGroup(palette, { includeBacking: theme === 'light', id: 'harpia-mark' }), 4))
  lines.push('  </g>')
  lines.push(
    indent(
      renderVectorTextGroup(HARPIA_WORDMARK, palette.wordmark, {
        x: textX,
        y: textY,
        scale: textScale,
        id: 'harpia-wordmark',
      }),
      2,
    ),
  )
  lines.push('</svg>')
  return `${lines.join('\n')}\n`
}

/**
 * Render the canonical GitHub README hero banner (1280 x 360) matching the
 * proportions of `assets/harpia-banner.png` in 100% pure vector code.
 */
export function renderBannerSvg(options: { readonly theme?: 'dark' | 'light' } = {}): string {
  const theme = options.theme ?? 'dark'
  const palette = theme === 'dark' ? MARK_PALETTES.dark : MARK_PALETTES.light
  const bg = theme === 'dark' ? BRAND_COLORS.charcoal : BRAND_COLORS.paper
  const width = 1280
  const height = 360

  // Place mark and wordmark optically centered as a unified composition
  const markScale = 0.308
  const markX = 126
  const markY = 26
  const textScale = 1.0
  const textX = 442
  const textY = (height - HARPIA_WORDMARK.height * textScale) / 2

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" fill="none">`,
    '  <title>Harpia Studio</title>',
    `  <rect width="${width}" height="${height}" fill="${bg}"/>`,
    `  <g transform="translate(${markX}, ${markY}) scale(${markScale})">`,
    indent(renderMarkGroup(palette, { includeBacking: theme === 'light', id: 'harpia-mark' }), 4),
    '  </g>',
    indent(
      renderVectorTextGroup(HARPIA_WORDMARK, palette.wordmark, {
        x: textX,
        y: textY,
        scale: textScale,
        id: 'harpia-wordmark',
      }),
      2,
    ),
    '</svg>',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * Render the 1200 x 630 Open Graph social card with subtle technical grid,
 * rust-orange accent bar, mark, and HARPIA wordmark.
 */
export function renderOgCardSvg(): string {
  const width = 1200
  const height = 630
  const palette = MARK_PALETTES.dark
  const markScale = 0.35
  const markX = 110
  const markY = 120
  const textScale = 0.94
  const textX = 472
  const textY = 216

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" fill="none">`,
    '  <title>Harpia Studio: Rust-powered Agent Development Environment</title>',
    `  <rect width="${width}" height="${height}" fill="${BRAND_COLORS.charcoal}"/>`,
    // Subtle precision engineering grid
    `  <g stroke="${BRAND_COLORS.charcoalBorder}" stroke-opacity="0.45" stroke-width="1">`,
  ]
  for (let x = 60; x < width; x += 60) {
    lines.push(`    <line x1="${x}" y1="0" x2="${x}" y2="${height}"/>`)
  }
  for (let y = 60; y < height; y += 60) {
    lines.push(`    <line x1="0" y1="${y}" x2="${width}" y2="${y}"/>`)
  }
  lines.push('  </g>')
  // Top and bottom structural framing accent bars
  lines.push(`  <rect x="0" y="0" width="${width}" height="6" fill="${BRAND_COLORS.rustOrange}"/>`)
  lines.push(
    `  <rect x="472" y="352" width="120" height="6" rx="3" fill="${BRAND_COLORS.rustOrange}"/>`,
  )
  // Mark + Wordmark
  lines.push(`  <g transform="translate(${markX}, ${markY}) scale(${markScale})">`)
  lines.push(indent(renderMarkGroup(palette, { includeBacking: false, id: 'harpia-mark' }), 4))
  lines.push('  </g>')
  lines.push(
    indent(
      renderVectorTextGroup(HARPIA_WORDMARK, BRAND_COLORS.white, {
        x: textX,
        y: textY,
        scale: textScale,
        id: 'harpia-wordmark',
      }),
      2,
    ),
  )
  // Clean geometric tagline strip aligned strictly within the HARPIA wordmark span
  lines.push(
    `  <text x="472" y="404" fill="${BRAND_COLORS.silver}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="21" letter-spacing="1.2">AGENT DEVELOPMENT ENVIRONMENT</text>`,
  )
  lines.push(
    `  <text x="472" y="446" fill="${BRAND_COLORS.muted}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="18" letter-spacing="0.8">Rust + Tauri v2  |  getharpia.dev</text>`,
  )
  lines.push('</svg>')
  return `${lines.join('\n')}\n`
}

function indent(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces)
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? `${pad}${line}` : line))
    .join('\n')
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}
