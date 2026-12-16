import type { ThreadId } from "@harpia/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

export const PEER_RATE_LIMIT_MAX = 6;
export const PEER_RATE_LIMIT_WINDOW_MS = 120_000;
export const MAX_PEER_HOP_DEPTH = 4;
export const MAX_WORKER_DEPTH = 3;
export const MAX_LINKED_SENDER_TITLE_LENGTH = 200;

export const PeerMessagingGuardErrorCode = Schema.Literals([
  "self_send_blocked",
  "peer_hop_depth_exceeded",
  "peer_rate_limit_exceeded",
  "peer_envelope_impersonation",
  "worker_depth_exceeded",
]);
export type PeerMessagingGuardErrorCode = typeof PeerMessagingGuardErrorCode.Type;

export class PeerMessagingGuardError extends Schema.TaggedError<PeerMessagingGuardError>()(
  "PeerMessagingGuardError",
  {
    code: PeerMessagingGuardErrorCode,
    message: Schema.String,
  },
) {}

export interface CheckPeerSendInput {
  readonly senderThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly text: string;
  readonly callerHopDepth: number;
}

export interface CheckPeerSendResult {
  readonly nextHopDepth: number;
}

export interface CheckWorkerDepthInput {
  readonly callerWorkerDepth: number;
}

export interface CheckWorkerDepthResult {
  readonly nextWorkerDepth: number;
}

export interface LinkedSenderMetadataInput {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

export interface PeerMessagingGuardShape {
  readonly checkPeerSend: (
    input: CheckPeerSendInput,
  ) => Effect.Effect<CheckPeerSendResult, PeerMessagingGuardError>;
  readonly checkWorkerDepth: (
    input: CheckWorkerDepthInput,
  ) => Effect.Effect<CheckWorkerDepthResult, PeerMessagingGuardError>;
  readonly sanitizeLinkedSenderMetadata: (
    input: LinkedSenderMetadataInput,
  ) => LinkedSenderMetadataInput;
}

export class PeerMessagingGuard extends Context.Service<
  PeerMessagingGuard,
  PeerMessagingGuardShape
>()("harpia/mcp/PeerMessagingGuard") {}

export interface PeerMessagingGuardOptions {
  readonly now?: () => number;
}

const isZeroWidthOrBidi = (code: number): boolean =>
  code === 0x00ad ||
  code === 0xfeff ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x206f);

const isDisallowedControl = (code: number, keepWhitespaceControls: boolean): boolean => {
  if (keepWhitespaceControls && (code === 0x09 || code === 0x0a || code === 0x0d)) {
    return false;
  }
  return (code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
};

export const normalizePeerGuardText = (text: string): string => {
  let result = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isZeroWidthOrBidi(code) || isDisallowedControl(code, true)) {
      continue;
    }
    result += text[i]!;
  }
  return result;
};

const SPOOFED_ENVELOPE_MARKERS: readonly string[] = [
  "[harpia peer agent message",
  "[harpia:",
  "</peer_agent_message",
  "<peer_agent_message",
];

export const detectPeerEnvelopeImpersonation = (text: string): string | null => {
  const normalized = normalizePeerGuardText(text)
    .replace(/[ \t]+/g, " ")
    .toLowerCase();
  for (const marker of SPOOFED_ENVELOPE_MARKERS) {
    if (normalized.includes(marker)) {
      return marker;
    }
  }
  return null;
};

const stripAllControlAndBidi = (value: string, replaceLineBreaksWithSpace: boolean): string => {
  let result = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (isZeroWidthOrBidi(code)) {
      continue;
    }
    if (replaceLineBreaksWithSpace && (code === 0x09 || code === 0x0a || code === 0x0d)) {
      result += " ";
      continue;
    }
    if (isDisallowedControl(code, false)) {
      continue;
    }
    result += value[i]!;
  }
  return result;
};

const sanitizeLinkedSenderTitle = (
  title: string,
  maxLength = MAX_LINKED_SENDER_TITLE_LENGTH,
): string => {
  const cleaned = stripAllControlAndBidi(title, true).replace(/\s+/g, " ").trim();
  const limit = Math.max(0, Math.floor(maxLength));
  return cleaned.length > limit ? cleaned.slice(0, limit).trimEnd() : cleaned;
};

const SAFE_LINKED_SENDER_ID = /^[A-Za-z0-9._:@-]+$/;

const sanitizeLinkedSenderId = (value: string): string => {
  const cleaned = stripAllControlAndBidi(value, false).trim();
  return SAFE_LINKED_SENDER_ID.test(cleaned) ? cleaned : "";
};

export const sanitizeLinkedSenderMetadata = (
  input: LinkedSenderMetadataInput,
): LinkedSenderMetadataInput => ({
  environmentId: sanitizeLinkedSenderId(input.environmentId),
  threadId: sanitizeLinkedSenderId(input.threadId),
  title: sanitizeLinkedSenderTitle(input.title),
});

const normalizeDepth = (depth: number): number =>
  Number.isFinite(depth) && depth > 0 ? Math.floor(depth) : 0;

const makeWithOptions = Effect.fn("PeerMessagingGuard.make")(function* (
  options: PeerMessagingGuardOptions = {},
) {
  const rateWindows = yield* SynchronizedRef.make<ReadonlyMap<string, readonly number[]>>(
    new Map(),
  );
  const currentTimeMillis: Effect.Effect<number> = options.now
    ? Effect.sync(options.now)
    : Clock.currentTimeMillis;

  const checkPeerSend: PeerMessagingGuardShape["checkPeerSend"] = Effect.fn(
    "PeerMessagingGuard.checkPeerSend",
  )(function* (input) {
    if (input.senderThreadId === input.targetThreadId) {
      return yield* new PeerMessagingGuardError({
        code: "self_send_blocked",
        message: `Thread ${input.senderThreadId} cannot send a peer message to itself.`,
      });
    }

    const nextHopDepth = normalizeDepth(input.callerHopDepth) + 1;
    if (nextHopDepth > MAX_PEER_HOP_DEPTH) {
      return yield* new PeerMessagingGuardError({
        code: "peer_hop_depth_exceeded",
        message: `Peer message hop depth ${nextHopDepth} exceeds maximum allowed depth of ${MAX_PEER_HOP_DEPTH}.`,
      });
    }

    const spoofedMarker = detectPeerEnvelopeImpersonation(input.text);
    if (spoofedMarker !== null) {
      return yield* new PeerMessagingGuardError({
        code: "peer_envelope_impersonation",
        message: `Peer message rejected because it contains a spoofed Harpia envelope marker (${spoofedMarker}).`,
      });
    }

    const nowMs = yield* currentTimeMillis;
    const pairKey = `${input.senderThreadId}->${input.targetThreadId}`;
    const allowed = yield* SynchronizedRef.modify(rateWindows, (current) => {
      const cutoff = nowMs - PEER_RATE_LIMIT_WINDOW_MS;
      const existing = current.get(pairKey) ?? [];
      const recent = existing.filter((timestamp) => timestamp > cutoff);
      if (recent.length >= PEER_RATE_LIMIT_MAX) {
        const next = new Map(current);
        next.set(pairKey, recent);
        return [false, next] as const;
      }
      const next = new Map(current);
      next.set(pairKey, [...recent, nowMs]);
      return [true, next] as const;
    });

    if (!allowed) {
      return yield* new PeerMessagingGuardError({
        code: "peer_rate_limit_exceeded",
        message: `Peer message rate limit exceeded for ${input.senderThreadId} -> ${input.targetThreadId} (max ${PEER_RATE_LIMIT_MAX} messages per ${PEER_RATE_LIMIT_WINDOW_MS / 1000}s).`,
      });
    }

    return { nextHopDepth };
  });

  const checkWorkerDepth: PeerMessagingGuardShape["checkWorkerDepth"] = Effect.fn(
    "PeerMessagingGuard.checkWorkerDepth",
  )(function* (input) {
    const nextWorkerDepth = normalizeDepth(input.callerWorkerDepth) + 1;
    if (nextWorkerDepth > MAX_WORKER_DEPTH) {
      return yield* new PeerMessagingGuardError({
        code: "worker_depth_exceeded",
        message: `Worker delegation depth ${nextWorkerDepth} exceeds maximum allowed depth of ${MAX_WORKER_DEPTH}.`,
      });
    }
    return { nextWorkerDepth };
  });

  return PeerMessagingGuard.of({
    checkPeerSend,
    checkWorkerDepth,
    sanitizeLinkedSenderMetadata,
  });
});

export const layer = Layer.effect(PeerMessagingGuard, makeWithOptions());

export const __testing = {
  make: makeWithOptions,
};
