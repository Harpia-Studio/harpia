import { describe, expect, it } from 'vitest'
import {
  ALL_BUILTIN_PRESETS,
  BUILTIN_DARK_PRESETS,
  BUILTIN_LIGHT_PRESETS,
  HARPIA_THEME_SHARE_PREFIX,
  buildCssTokensForPreset,
  contrastRatio,
  decodeThemeShareCode,
  encodeThemeShareCode,
  normalizeHexColor,
  type HarpiaThemePreset
} from './harpia-theme-presets'

describe('harpia-theme-presets', () => {
  it('normalizes 3-char and 6-char HEX inputs and rejects non-HEX payloads', () => {
    expect(normalizeHexColor('#d9531e')).toBe('#D9531E')
    expect(normalizeHexColor('1d1d20')).toBe('#1D1D20')
    expect(normalizeHexColor('#f0a')).toBe('#FF00AA')
    expect(normalizeHexColor('  #abc  ')).toBe('#AABBCC')

    expect(normalizeHexColor('')).toBeNull()
    expect(normalizeHexColor('#12345')).toBeNull()
    expect(normalizeHexColor('red')).toBeNull()
    expect(normalizeHexColor('#D9531E;background:url(evil)')).toBeNull()
  })

  it('meets WCAG AAA primary and AA muted contrast on every built-in dark and light preset', () => {
    expect(BUILTIN_DARK_PRESETS.length).toBeGreaterThanOrEqual(5)
    expect(BUILTIN_LIGHT_PRESETS.length).toBeGreaterThanOrEqual(4)

    for (const preset of ALL_BUILTIN_PRESETS) {
      const primaryCr = contrastRatio(preset.colors.foreground, preset.colors.background)
      const mutedCr = contrastRatio(preset.colors.mutedForeground, preset.colors.surface)
      expect(primaryCr, `${preset.id} primary contrast`).toBeGreaterThanOrEqual(7.0)
      expect(mutedCr, `${preset.id} muted contrast`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('derives WCAG-accessible accent ink and button fill even from extreme user accents', () => {
    const darkLowContrastAccent: HarpiaThemePreset = {
      ...BUILTIN_DARK_PRESETS[0],
      id: 'custom-low-accent',
      builtIn: false,
      colors: {
        ...BUILTIN_DARK_PRESETS[0].colors,
        accent: '#3A180B'
      }
    }
    const darkTokens = buildCssTokensForPreset(darkLowContrastAccent)
    expect(
      contrastRatio(darkTokens['--harpia-rust-ink'], darkLowContrastAccent.colors.surface)
    ).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio('#FFFFFF', darkTokens['--harpia-rust-fill'])).toBeGreaterThanOrEqual(4.5)

    const lightBrightAccent: HarpiaThemePreset = {
      ...BUILTIN_LIGHT_PRESETS[0],
      id: 'custom-bright-accent',
      builtIn: false,
      colors: {
        ...BUILTIN_LIGHT_PRESETS[0].colors,
        accent: '#FF9E66'
      }
    }
    const lightTokens = buildCssTokensForPreset(lightBrightAccent)
    expect(
      contrastRatio(lightTokens['--harpia-rust-ink'], lightBrightAccent.colors.surface)
    ).toBeGreaterThanOrEqual(4.5)
    const neonYellowAccent: HarpiaThemePreset = {
      ...BUILTIN_DARK_PRESETS[0],
      id: 'custom-neon-yellow',
      builtIn: false,
      colors: {
        ...BUILTIN_DARK_PRESETS[0].colors,
        accent: '#FFFF00'
      }
    }
    const yellowTokens = buildCssTokensForPreset(neonYellowAccent)
    expect(contrastRatio('#FFFFFF', yellowTokens['--harpia-rust-fill'])).toBeGreaterThanOrEqual(4.5)
  })

  it('round-trips every built-in preset and custom Unicode names through offline share codes', () => {
    for (const preset of ALL_BUILTIN_PRESETS) {
      const code = encodeThemeShareCode(preset)
      expect(code.startsWith(HARPIA_THEME_SHARE_PREFIX)).toBe(true)
      const decoded = decodeThemeShareCode(code)
      expect(decoded.ok).toBe(true)
      if (!decoded.ok) continue
      expect(decoded.theme.name).toBe(preset.name)
      expect(decoded.theme.mode).toBe(preset.mode)
      expect(decoded.theme.colors).toEqual(preset.colors)
      expect(decoded.theme.builtIn).toBe(false)
    }

    const customCode = encodeThemeShareCode({
      name: 'Café Ferrugem\n\t\x00',
      mode: 'dark',
      colors: BUILTIN_DARK_PRESETS[0].colors
    })
    const decoded = decodeThemeShareCode(customCode)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.theme.name).toBe('Café Ferrugem')
    }
  })

  it('rejects malformed, unsupported-version, and CSS-injection offline share codes', () => {
    const makeCode = (obj: unknown) =>
      `${HARPIA_THEME_SHARE_PREFIX}${Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')}`

    const invalidCases = [
      '',
      '   ',
      'OTHER-PREFIX:abc',
      `${HARPIA_THEME_SHARE_PREFIX}not!valid!base64`,
      `${HARPIA_THEME_SHARE_PREFIX}${'A'.repeat(1100)}`,
      makeCode({ v: 2, n: 'Future', m: 'd', c: Array(8).fill('111111') }),
      makeCode({ v: 1, n: 'BadMode', m: 'neon', c: Array(8).fill('111111') }),
      makeCode({ v: 1, n: 'ShortPalette', m: 'd', c: ['111111', '222222'] }),
      makeCode({
        v: 1,
        n: 'CssInjection',
        m: 'd',
        c: [
          '18181a',
          'red;background:url(https://evil.example)',
          '232327',
          '252529',
          '2e2e34',
          'f4f4f5',
          '9a9aa3',
          'd9531e'
        ]
      })
    ]

    for (const bad of invalidCases) {
      const res = decodeThemeShareCode(bad)
      expect(res.ok, `should reject: ${bad}`).toBe(false)
    }
  })
})
