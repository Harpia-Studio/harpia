/**
 * Pure parametric geometric vector typography for the HARPIA wordmark and
 * release-channel badges (DEV / PRE).
 *
 * Zero font files and zero `<text>` elements: every glyph is compiled from
 * mathematical stroke geometry so rendering is 100% deterministic across
 * Linux, macOS, Windows, browsers, Tauri icons, and headless CI.
 */

import { fmt } from './dsl.ts'

export interface VectorGlyph {
  readonly char: string
  readonly width: number
  readonly height: number
  readonly paths: readonly string[]
}

/**
 * Cap height of the canonical HARPIA wordmark coordinate space.
 * Stroke width is 22 (exact 1:5 ratio), horizontal bar thickness is 20.
 */
export const WORDMARK_CAP_HEIGHT = 110

const H = WORDMARK_CAP_HEIGHT
const S = 22 // vertical stem width
const BAR = 20 // horizontal bar thickness

/**
 * Geometric letter definitions faithful to the Harpia Studio angular stencil
 * wordmark: split diagonal crossbar on A, open-counter lower bowl on R and P.
 */
const WORDMARK_GLYPHS: Readonly<Record<string, VectorGlyph>> = {
  H: {
    char: 'H',
    width: 105,
    height: H,
    paths: [
      `M 0,0 H ${S} V ${H} H 0 Z`,
      `M ${105 - S},0 H 105 V ${H} H ${105 - S} Z`,
      `M ${S},45 H ${105 - S} V ${45 + BAR} H ${S} Z`,
    ],
  },
  A: {
    char: 'A',
    width: 128,
    height: H,
    paths: [
      // Left diagonal leg (exact slope dx/dy = -52/110)
      'M 52,0 L 76,0 L 24,110 L 0,110 Z',
      // Right diagonal leg + detached stencil crossbar (constant 14.15px parallel gap)
      'M 52,0 L 76,0 L 128,110 L 104,110 L 93.6,88 L 48.55,88 L 58,68 L 84.15,68 L 64,25.4 Z',
    ],
  },
  R: {
    char: 'R',
    width: 105,
    height: H,
    paths: [
      // Left vertical stem
      `M 0,0 H ${S} V ${H} H 0 Z`,
      // Open-counter semicircular bowl (R_out=39, R_in=19 centered at (63, 39))
      // meeting the parallel diagonal leg smoothly at (77, 75.4) on the outer circle
      [
        `M ${S},0`,
        'L 63,0',
        'A 39,39 0 0 1 77,75.4',
        'L 104.3,110',
        'L 77,110',
        'L 36,58',
        'L 63,58',
        'A 19,19 0 0 0 63,20',
        `L ${S},20 Z`,
      ].join(' '),
    ],
  },
  P: {
    char: 'P',
    width: 102,
    height: H,
    paths: [
      // Left vertical stem
      `M 0,0 H ${S} V ${H} H 0 Z`,
      // Open-counter semicircular bowl matching R, sliced cleanly at the left inner slant
      [
        `M ${S},0`,
        'L 63,0',
        'A 39,39 0 0 1 63,78',
        'L 42,78',
        'L 33,58',
        'L 63,58',
        'A 19,19 0 0 0 63,20',
        `L ${S},20 Z`,
      ].join(' '),
    ],
  },
  I: {
    char: 'I',
    width: S,
    height: H,
    paths: [`M 0,0 H ${S} V ${H} H 0 Z`],
  },
  D: {
    char: 'D',
    width: 102,
    height: H,
    paths: [
      [
        'M 0,0 L 47,0',
        'A 55,55 0 0 1 47,110',
        'L 0,110 Z',
        'M 22,20 L 47,20',
        'A 35,35 0 0 1 47,90',
        'L 22,90 Z',
      ].join(' '),
    ],
  },
  E: {
    char: 'E',
    width: 90,
    height: H,
    paths: [
      `M 0,0 H 90 V ${BAR} H ${S} V 45 H 80 V ${45 + BAR} H ${S} V ${H - BAR} H 90 V ${H} H 0 Z`,
    ],
  },
  V: {
    char: 'V',
    width: 116,
    height: H,
    paths: ['M 0,0 L 24,0 L 58,82 L 92,0 L 116,0 L 70,110 L 46,110 Z'],
  },
}

/** Optical pair kerning adjustments for HARPIA and badge labels. */
const KERNING_PAIRS: Readonly<Record<string, number>> = {
  HA: 13,
  AR: 13,
  RP: 18,
  PI: 18,
  IA: 13,
  DE: 16,
  EV: 10,
  PR: 16,
  RE: 16,
}

const DEFAULT_TRACKING = 16

export interface LaidOutGlyph {
  readonly char: string
  readonly x: number
  readonly glyph: VectorGlyph
}

export interface VectorWordLayout {
  readonly text: string
  readonly width: number
  readonly height: number
  readonly glyphs: readonly LaidOutGlyph[]
}

/** Layout a string of supported uppercase geometric glyphs with optical kerning. */
export function layoutVectorText(text: string, trackingScale = 1): VectorWordLayout {
  const upper = text.toUpperCase()
  const glyphs: LaidOutGlyph[] = []
  let cursorX = 0

  for (let i = 0; i < upper.length; i += 1) {
    const ch = upper[i]
    if (!ch) continue
    if (ch === ' ') {
      cursorX += 40 * trackingScale
      continue
    }
    const glyph = WORDMARK_GLYPHS[ch]
    if (!glyph) {
      throw new Error(`Unsupported vector glyph '${ch}' in '${text}'`)
    }
    glyphs.push({ char: ch, x: cursorX, glyph })
    cursorX += glyph.width

    const nextCh = upper[i + 1]
    if (nextCh && nextCh !== ' ') {
      const pairGap = KERNING_PAIRS[`${ch}${nextCh}`] ?? DEFAULT_TRACKING
      cursorX += pairGap * trackingScale
    }
  }

  return {
    text: upper,
    width: Math.round(cursorX * 100) / 100,
    height: WORDMARK_CAP_HEIGHT,
    glyphs,
  }
}

/** Canonical precomputed layout for the "HARPIA" wordmark. */
export const HARPIA_WORDMARK: VectorWordLayout = layoutVectorText('HARPIA')

/** Render a laid-out vector text block inside an SVG `<g>` transform. */
export function renderVectorTextGroup(
  layout: VectorWordLayout,
  fill: string,
  options?: { readonly x?: number; readonly y?: number; readonly scale?: number; readonly id?: string },
): string {
  const x = options?.x ?? 0
  const y = options?.y ?? 0
  const scale = options?.scale ?? 1
  const idAttr = options?.id ? ` id="${options.id}"` : ''
  const transform =
    scale === 1
      ? `translate(${fmt(x)}, ${fmt(y)})`
      : `translate(${fmt(x)}, ${fmt(y)}) scale(${fmt(scale)})`

  const parts: string[] = [`<g${idAttr} transform="${transform}" fill="${fill}">`]
  for (const item of layout.glyphs) {
    const useEvenOdd = item.char === 'D'
    const fillRuleAttr = useEvenOdd ? ' fill-rule="evenodd"' : ''
    parts.push(`  <g transform="translate(${fmt(item.x)}, 0)">`)
    for (const d of item.glyph.paths) {
      parts.push(`    <path d="${d}"${fillRuleAttr}/>`)
    }
    parts.push('  </g>')
  }
  parts.push('</g>')
  return parts.join('\n')
}
