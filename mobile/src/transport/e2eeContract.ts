export const MOBILE_E2EE_MIN_VERSION = 2;

export interface PairedHostProfile {
  hostId: string;
  label: string;
  directWsUrl?: string;
  relayUrl?: string;
  hostPubKeyB64: string;
  transcriptHashB64: string;
  e2eeVersion: 1 | 2;
}

export function shouldRejectE2eeDowngrade(
  latchedVersion: number | null,
  offeredVersion: number
): boolean {
  if (latchedVersion !== null && offeredVersion < latchedVersion) {
    return true;
  }
  return offeredVersion < 1;
}
