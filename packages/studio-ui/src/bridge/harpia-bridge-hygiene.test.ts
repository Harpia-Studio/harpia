import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const STUDIO_UI_SRC = path.resolve(__dirname, '..')

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkSourceFiles(full, out)
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.includes('.test.') &&
      !entry.name.includes('.fixture.')
    ) {
      out.push(full)
    }
  }
  return out
}

describe('Harpia bridge & proxy anti-regression hygiene gate', () => {
  it('forbids method.startsWith(...) catch-alls in harpia-runtime-rpc-extended.ts', () => {
    const file = path.join(STUDIO_UI_SRC, 'bridge/harpia-runtime-rpc-extended.ts')
    const src = fs.readFileSync(file, 'utf8')
    const matches = src.match(/method\.startsWith\s*\(/g) ?? []
    expect(matches, 'All extended RPCs must be explicitly enumerated; no prefix catch-alls').toEqual([])
  })

  it('forbids redundant `as never` casts in core bridge files', () => {
    const bridgeFiles = [
      'bridge/harpia-runtime-client.ts',
      'bridge/harpia-runtime-rpc-extended.ts',
      'bridge/install-harpia-api.ts'
    ]
    for (const rel of bridgeFiles) {
      const src = fs.readFileSync(path.join(STUDIO_UI_SRC, rel), 'utf8')
      const matches = src.match(/\bas\s+never\b/g) ?? []
      expect(matches, `${rel} must not bypass TypeScript with \`as never\``).toEqual([])
    }
  })

  it('forbids `new Proxy({}, ...)` without a `has` trap across bridge, web preload-api, and store', () => {
    const dirs = [
      path.join(STUDIO_UI_SRC, 'bridge'),
      path.join(STUDIO_UI_SRC, 'renderer/src/web'),
      path.join(STUDIO_UI_SRC, 'renderer/src/store')
    ]
    const offenders: string[] = []
    for (const dir of dirs) {
      for (const file of walkSourceFiles(dir)) {
        const src = fs.readFileSync(file, 'utf8')
        const re = /new Proxy\(\s*\{\s*\}(?:\s+as\s+[^,]+)?\s*,/g
        let m: RegExpExecArray | null
        while ((m = re.exec(src)) !== null) {
          const slice = src.slice(m.index, m.index + 600)
          if (!/\bhas\s*[:(]/.test(slice)) {
            offenders.push(`${path.relative(STUDIO_UI_SRC, file)}@${m.index}`)
          }
        }
      }
    }
    expect(offenders, 'Every empty-target Proxy must implement a `has` trap').toEqual([])
  })
})
