import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from './node-crypto-shim'

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('node-crypto-shim', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('randomUUID', () => {
    it('generates valid RFC 4122 v4 UUIDs when crypto.randomUUID is unavailable on LAN HTTP origins', () => {
      const realCrypto = globalThis.crypto
      vi.stubGlobal('crypto', {
        getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
        randomUUID: undefined
      })

      const seen = new Set<string>()
      for (let i = 0; i < 64; i += 1) {
        const id = randomUUID()
        expect(id).toMatch(UUID_V4_PATTERN)
        seen.add(id)
      }
      expect(seen.size).toBe(64)
    })

    it('uses crypto.randomUUID when available', () => {
      const id = randomUUID()
      expect(id).toMatch(UUID_V4_PATTERN)
    })
  })

  describe('randomBytes', () => {
    it('returns exact length with non-zero entropy for standard and >65536-byte requests', () => {
      const small = randomBytes(32)
      expect(small).toBeInstanceOf(Uint8Array)
      expect(small.length).toBe(32)
      expect(small.some((b) => b !== 0)).toBe(true)

      const large = randomBytes(70000)
      expect(large).toBeInstanceOf(Uint8Array)
      expect(large.length).toBe(70000)
      expect(large.subarray(0, 65536).some((b) => b !== 0)).toBe(true)
      expect(large.subarray(65536).some((b) => b !== 0)).toBe(true)
    })

    it('returns an empty Uint8Array for size 0 and rejects invalid sizes', () => {
      expect(randomBytes(0).length).toBe(0)
      expect(() => randomBytes(-1)).toThrow(RangeError)
      expect(() => randomBytes(1.5)).toThrow(RangeError)
      expect(() => randomBytes(Number.NaN)).toThrow(RangeError)
    })
  })

  describe('timingSafeEqual', () => {
    it('returns true for equal buffers and false for a single-bit difference', () => {
      const a = new Uint8Array([0x10, 0x20, 0x30, 0x40])
      const b = new Uint8Array([0x10, 0x20, 0x30, 0x40])
      const c = new Uint8Array([0x10, 0x20, 0x30, 0x41])

      expect(timingSafeEqual(a, b)).toBe(true)
      expect(timingSafeEqual(a, c)).toBe(false)
      expect(timingSafeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true)
    })

    it('respects subarray byteOffset and throws RangeError on length mismatch', () => {
      const backing = new Uint8Array([0xff, 0x01, 0x02, 0x03, 0xee])
      const slice = backing.subarray(1, 4)
      expect(timingSafeEqual(slice, new Uint8Array([0x01, 0x02, 0x03]))).toBe(true)
      expect(() => timingSafeEqual(new Uint8Array(3), new Uint8Array(4))).toThrow(RangeError)
    })
  })

  describe('createHash', () => {
    it('matches NIST test vectors for sha256, sha384, and sha512', () => {
      expect(createHash('sha256').update('abc').digest('hex')).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
      )
      expect(createHash('SHA-256').update('a').update(new Uint8Array([0x62, 0x63])).digest('hex')).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
      )
      expect(createHash('sha384').update('abc').digest('hex')).toBe(
        'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7'
      )
      expect(createHash('sha512').update('abc').digest('hex')).toBe(
        'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f'
      )
    })

    it('returns raw Uint8Array bytes when encoding is omitted and rejects unsupported algorithms', () => {
      const raw = createHash('sha256').update('abc').digest()
      expect(raw).toBeInstanceOf(Uint8Array)
      expect(raw.length).toBe(32)
      expect(raw[0]).toBe(0xba)
      expect(() => createHash('md5')).toThrow(/Unsupported hash algorithm/)
    })
  })
})
