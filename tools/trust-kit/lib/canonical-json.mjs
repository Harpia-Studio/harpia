/**
 * canonical-json.mjs: key-sorted JSON so equal data always serializes (and hashes) the same.
 *
 * Contract: `sortKeys` returns a deep copy with object keys sorted; arrays keep their order.
 * `canonicalJson` is the compact serialization of that copy and is what snapshot equality uses.
 * `hashOf` is the sha256 hex of the canonical form.
 */
import { createHash } from 'node:crypto';

/** Recursively key-sorted copy of `value`. */
export function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

/** Compact JSON with sorted keys; `undefined` serializes as the string "undefined" so absent differs from null. */
export const canonicalJson = (value) => (value === undefined ? 'undefined' : JSON.stringify(sortKeys(value)));

/** sha256 hex of the canonical JSON of `value`. */
export const hashOf = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');
