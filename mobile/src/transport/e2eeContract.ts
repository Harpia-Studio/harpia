export const MOBILE_E2EE_MIN_VERSION = 2;
export const MOBILE_E2EE_PREFERRED_PQC_VERSION = 3;

export interface PairedHostProfile {
  hostId: string;
  label: string;
  directWsUrl?: string;
  relayUrl?: string;
  hostPubKeyB64: string;
  pqcFingerprintHex?: string;
  transcriptHashB64: string;
  e2eeVersion: 2 | 3;
}

export function shouldRejectE2eeDowngrade(
  latchedVersion: number | null,
  offeredVersion: number
): boolean {
  if (!Number.isInteger(offeredVersion) || offeredVersion < MOBILE_E2EE_MIN_VERSION) {
    return true;
  }
  if (latchedVersion !== null) {
    if (!Number.isInteger(latchedVersion) || offeredVersion < latchedVersion) {
      return true;
    }
  }
  return false;
}
