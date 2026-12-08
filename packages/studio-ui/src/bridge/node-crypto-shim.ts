import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'

export function createHash(algorithm: string) {
  const norm = algorithm.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (norm !== 'sha256') {
    throw new Error(`Unsupported hash algorithm in browser shim: ${algorithm}`)
  }
  let chunks: Uint8Array[] = []
  return {
    update(data: string | Uint8Array) {
      chunks.push(typeof data === 'string' ? utf8ToBytes(data) : data)
      return this
    },
    digest(encoding?: 'hex') {
      const totalLen = chunks.reduce((acc, c) => acc + c.length, 0)
      const merged = new Uint8Array(totalLen)
      let offset = 0
      for (const c of chunks) {
        merged.set(c, offset)
        offset += c.length
      }
      const digest = sha256(merged)
      chunks = []
      return encoding === 'hex' ? bytesToHex(digest) : digest
    }
  }
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID()
}

export default { createHash, randomUUID }
