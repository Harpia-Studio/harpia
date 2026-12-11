import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'

const MAX_GET_RANDOM_VALUES_BYTES = 65536

const HASH_ALGORITHMS: Readonly<Record<string, (data: Uint8Array) => Uint8Array>> = {
  sha256,
  sha384,
  sha512
}

export interface BrowserHash {
  update(data: string | ArrayBufferView): this
  digest(): Uint8Array
  digest(encoding: 'hex'): string
  digest(encoding?: 'hex'): string | Uint8Array
}

function toUint8Array(view: ArrayBufferView): Uint8Array {
  return view instanceof Uint8Array
    ? view
    : new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
}

export function createHash(algorithm: string): BrowserHash {
  const norm = algorithm.toLowerCase().replace(/[^a-z0-9]/g, '')
  const hashFn = HASH_ALGORITHMS[norm]
  if (!hashFn) {
    throw new Error(`Unsupported hash algorithm in browser shim: ${algorithm}`)
  }
  let chunks: Uint8Array[] = []
  function digest(): Uint8Array
  function digest(encoding: 'hex'): string
  function digest(encoding?: 'hex'): string | Uint8Array {
    const totalLen = chunks.reduce((acc, c) => acc + c.length, 0)
    const merged = new Uint8Array(totalLen)
    let offset = 0
    for (const c of chunks) {
      merged.set(c, offset)
      offset += c.length
    }
    const out = hashFn!(merged)
    chunks = []
    return encoding === 'hex' ? bytesToHex(out) : out
  }
  return {
    update(data: string | ArrayBufferView) {
      chunks.push(typeof data === 'string' ? utf8ToBytes(data) : toUint8Array(data))
      return this
    },
    digest
  }
}

export function randomBytes(size: number): Uint8Array {
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError(`Invalid randomBytes size: ${size}`)
  }
  const out = new Uint8Array(size)
  if (size === 0) {
    return out
  }
  const webCrypto = globalThis.crypto
  if (typeof webCrypto?.getRandomValues !== 'function') {
    throw new Error('Cryptographically secure randomness (crypto.getRandomValues) is unavailable')
  }
  for (let offset = 0; offset < size; offset += MAX_GET_RANDOM_VALUES_BYTES) {
    const end = Math.min(offset + MAX_GET_RANDOM_VALUES_BYTES, size)
    webCrypto.getRandomValues(out.subarray(offset, end))
  }
  return out
}

export function randomUUID(): string {
  const webCrypto = globalThis.crypto
  if (typeof webCrypto?.randomUUID === 'function') {
    return webCrypto.randomUUID()
  }
  // Non-HTTPS LAN origins omit crypto.randomUUID() even though getRandomValues() is available.
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytesToHex(bytes)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
  if (a.byteLength !== b.byteLength) {
    throw new RangeError('Input buffers must have the same byte length')
  }
  const viewA = toUint8Array(a)
  const viewB = toUint8Array(b)
  let diff = 0
  for (let i = 0; i < viewA.length; i += 1) {
    diff |= viewA[i]! ^ viewB[i]!
  }
  return diff === 0
}

export default { createHash, randomUUID, randomBytes, timingSafeEqual }
