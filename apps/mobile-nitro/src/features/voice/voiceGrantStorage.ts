import { VoiceTranscriptionDestination } from "@harpia/contracts";
import * as Schema from "effect/Schema";

import { harpiaPlatform } from "../../platform/native.ts";

const KEY = "harpia.voice.audio-grant.v1";
// Both Keychain and cache marker must name the same grant; clearing either revokes it on relaunch.
const MARKER_FILE = "voice-audio-grant-id";

const Grant = Schema.Struct({
  id: Schema.NonEmptyString,
  destination: VoiceTranscriptionDestination,
});
export type VoiceGrant = typeof Grant.Type;
const decodeGrant = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.NullOr(Grant)));

export async function readVoiceGrant(): Promise<VoiceGrant | null> {
  try {
    const raw = harpiaPlatform().getSecureItem(KEY);
    if (!raw) return null;
    const grant = decodeGrant(raw);
    if (!grant) return null;
    const marker = await harpiaPlatform().readCacheFile(MARKER_FILE);
    return marker === grant.id ? grant : null;
  } catch {
    return null;
  }
}

export async function writeVoiceGrant(grant: VoiceGrant | null): Promise<void> {
  try {
    await harpiaPlatform().writeCacheFile(MARKER_FILE, grant?.id ?? "");
  } catch (cause) {
    try {
      harpiaPlatform().setSecureItem(KEY, "null");
    } catch {}
    if (grant) throw cause;
    return;
  }
  try {
    harpiaPlatform().setSecureItem(KEY, JSON.stringify(grant));
  } catch (cause) {
    if (grant) throw cause;
  }
}
