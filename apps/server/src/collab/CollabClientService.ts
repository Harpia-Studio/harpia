// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-json-in-effect -- Collab relay HTTP client reads local studio attachments and exchanges JSON envelopes with external collab servers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as DateTime from "effect/DateTime";

import {
  type CollabAddMemberInput,
  type CollabBackupKeyExportResult,
  type CollabConnectInput,
  type CollabCreateInviteInput,
  type CollabCreateInviteResult,
  type CollabCreatePinInput,
  type CollabCreateThreadInput,
  type CollabInvite,
  type CollabMember,
  type CollabMessage,
  type CollabPublishRevisionInput,
  type CollabRealtimeEvent,
  type CollabReplyPinInput,
  type CollabRestoreBackupKeyInput,
  type CollabRevision,
  type CollabRole,
  type CollabSendMessageInput,
  type CollabSetPinStatusInput,
  type CollabSetVerdictInput,
  type CollabSpatialPin,
  type CollabStatusSnapshot,
  type CollabThreadDetail,
  type CollabThreadSummary,
  type CollabVerdict,
  type StudioArtifactDocument,
  type StudioDbManifest,
  type StudioUiManifest,
} from "@harpia/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  decryptHybridV2,
  decryptRoomBlob,
  encryptHybridV2ForRecipient,
  encryptRoomBlob,
  generateHybridKeyBundle,
  generateRoomKeyB64,
  isNativePqcSupported,
  type HybridEncryptedEnvelopeV2,
  type RoomEncryptedBlob,
  type SerializedHybridKeyBundle,
} from "../security/HarpiaCrypto.ts";

const COLLAB_SECRET_KEY = "harpia.collab.connection.v1";
const COLLAB_BACKUP_KEY_PREFIX = "hcb_backup_v1_";

interface CollabBackupPayloadV1 {
  readonly v: 1;
  readonly serverUrl: string;
  readonly userId: string;
  readonly displayName: string;
  readonly role: CollabRole;
  readonly keyBundle: SerializedHybridKeyBundle;
}

export function encodeCollabBackupKey(state: Omit<StoredCollabState, "sessionToken">): string {
  const payload: CollabBackupPayloadV1 = {
    v: 1,
    serverUrl: state.serverUrl,
    userId: state.userId,
    displayName: state.displayName,
    role: state.role,
    keyBundle: state.keyBundle,
  };
  return `${COLLAB_BACKUP_KEY_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

export function decodeCollabBackupKey(raw: string): CollabBackupPayloadV1 {
  const tokenLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));
  if (!tokenLine || !tokenLine.startsWith(COLLAB_BACKUP_KEY_PREFIX)) {
    throw new Error(
      `Invalid backup key format. Expected a key starting with "${COLLAB_BACKUP_KEY_PREFIX}".`,
    );
  }
  const encoded = tokenLine.slice(COLLAB_BACKUP_KEY_PREFIX.length).trim();
  const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Backup key payload is malformed.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) {
    throw new Error(`Unsupported backup key version: ${String(obj.v)}`);
  }
  const kb = obj.keyBundle as Record<string, unknown> | undefined;
  if (
    typeof obj.serverUrl !== "string" ||
    typeof obj.userId !== "string" ||
    typeof obj.displayName !== "string" ||
    (obj.role !== "admin" && obj.role !== "member") ||
    typeof kb !== "object" ||
    kb === null ||
    typeof kb.keyId !== "string" ||
    typeof kb.ed25519PublicKeyDer !== "string" ||
    typeof kb.ed25519PrivateKeyDer !== "string" ||
    typeof kb.x25519PublicKeyDer !== "string" ||
    typeof kb.x25519PrivateKeyDer !== "string" ||
    typeof kb.mlKem768PublicKeyDer !== "string" ||
    typeof kb.mlKem768PrivateKeyDer !== "string"
  ) {
    throw new Error("Backup key is missing required identity or cryptographic key fields.");
  }
  return obj as unknown as CollabBackupPayloadV1;
}

export class CollabClientError extends Schema.TaggedError<CollabClientError>()(
  "CollabClientError",
  {
    code: Schema.Literals([
      "not_connected",
      "auth_error",
      "network_error",
      "crypto_error",
      "invalid_request",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

interface StoredCollabState {
  readonly serverUrl: string;
  readonly userId: string;
  readonly displayName: string;
  readonly role: CollabRole;
  readonly sessionToken: string;
  readonly keyBundle: SerializedHybridKeyBundle;
}

function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

function parseInviteInput(raw: string): { readonly serverUrl?: string; readonly token: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("harpia-collab://")) {
    try {
      const url = new URL(trimmed);
      const token = url.searchParams.get("token") ?? "";
      const server = url.searchParams.get("server") ?? undefined;
      return { token, ...(server ? { serverUrl: server } : {}) };
    } catch {
      return { token: trimmed };
    }
  }
  return { token: trimmed };
}

class CollabHttpError extends Schema.TaggedError<CollabHttpError>()("CollabHttpError", {
  status: Schema.Number,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const isCollabHttpError = Schema.is(CollabHttpError);

async function collabFetchJson<T>(
  url: string,
  init: RequestInit & {
    readonly bearer?: string;
    readonly onUnauthorized?: () => Promise<string | null>;
  },
): Promise<T> {
  const exec = async (bearer?: string) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    };
    const response = await fetch(url, { ...init, headers });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    if (!response.ok) {
      const errMsg = typeof parsed.error === "string" ? parsed.error : `HTTP ${response.status}`;
      throw new CollabHttpError({ status: response.status, detail: errMsg });
    }
    return parsed as T;
  };

  try {
    return await exec(init.bearer);
  } catch (cause) {
    if (isCollabHttpError(cause) && cause.status === 401 && init.onUnauthorized) {
      const refreshedBearer = await init.onUnauthorized();
      if (refreshedBearer) {
        return await exec(refreshedBearer);
      }
    }
    throw cause;
  }
}

function signAuthChallenge(
  bundle: SerializedHybridKeyBundle,
  userId: string,
  nonce: string,
): { readonly ed25519Sig: string; readonly mlDsa65Sig?: string } {
  const payload = Buffer.from(`harpia-collab-auth:${userId}:${nonce}`, "utf8");
  const edPriv = NodeCrypto.createPrivateKey({
    key: Buffer.from(bundle.ed25519PrivateKeyDer, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const ed25519Sig = NodeCrypto.sign(null, payload, edPriv).toString("base64");
  if (bundle.mlDsa65PrivateKeyDer) {
    const pqPriv = NodeCrypto.createPrivateKey({
      key: Buffer.from(bundle.mlDsa65PrivateKeyDer, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const mlDsa65Sig = NodeCrypto.sign(null, payload, pqPriv).toString("base64");
    return { ed25519Sig, mlDsa65Sig };
  }
  return { ed25519Sig };
}

export interface CollabClientServiceShape {
  readonly status: () => Effect.Effect<CollabStatusSnapshot, CollabClientError>;
  readonly connect: (
    input: CollabConnectInput,
  ) => Effect.Effect<CollabStatusSnapshot, CollabClientError>;
  readonly disconnect: () => Effect.Effect<CollabStatusSnapshot, CollabClientError>;
  readonly exportBackupKey: () => Effect.Effect<CollabBackupKeyExportResult, CollabClientError>;
  readonly restoreBackupKey: (
    input: CollabRestoreBackupKeyInput,
  ) => Effect.Effect<CollabStatusSnapshot, CollabClientError>;
  readonly updateServerUrl: (
    nextUrl: string,
  ) => Effect.Effect<CollabStatusSnapshot, CollabClientError>;
  readonly listMembers: () => Effect.Effect<ReadonlyArray<CollabMember>, CollabClientError>;
  readonly createInvite: (
    input: CollabCreateInviteInput,
  ) => Effect.Effect<CollabCreateInviteResult, CollabClientError>;
  readonly listInvites: () => Effect.Effect<ReadonlyArray<CollabInvite>, CollabClientError>;
  readonly revokeInvite: (inviteId: string) => Effect.Effect<boolean, CollabClientError>;
  readonly revokeMember: (userId: string) => Effect.Effect<boolean, CollabClientError>;
  readonly listThreads: () => Effect.Effect<ReadonlyArray<CollabThreadSummary>, CollabClientError>;
  readonly createThread: (
    input: CollabCreateThreadInput,
  ) => Effect.Effect<CollabThreadSummary, CollabClientError>;
  readonly addMember: (input: CollabAddMemberInput) => Effect.Effect<boolean, CollabClientError>;
  readonly getThread: (threadId: string) => Effect.Effect<CollabThreadDetail, CollabClientError>;
  readonly publishRevision: (
    input: CollabPublishRevisionInput,
  ) => Effect.Effect<CollabRevision, CollabClientError>;
  readonly sendMessage: (
    input: CollabSendMessageInput,
  ) => Effect.Effect<CollabMessage, CollabClientError>;
  readonly createPin: (
    input: CollabCreatePinInput,
  ) => Effect.Effect<CollabSpatialPin, CollabClientError>;
  readonly replyPin: (input: CollabReplyPinInput) => Effect.Effect<boolean, CollabClientError>;
  readonly setPinStatus: (
    input: CollabSetPinStatusInput,
  ) => Effect.Effect<boolean, CollabClientError>;
  readonly setVerdict: (
    input: CollabSetVerdictInput,
  ) => Effect.Effect<CollabVerdict, CollabClientError>;
  readonly subscribeEvents: () => Stream.Stream<CollabRealtimeEvent>;
}

export class CollabClientService extends Context.Service<
  CollabClientService,
  CollabClientServiceShape
>()("harpia/collab/CollabClientService") {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const eventPubSub = yield* PubSub.unbounded<CollabRealtimeEvent>();

  let realtimeWs: globalThis.WebSocket | null = null;
  let realtimeWsKey: string | null = null;
  let reconnectFiber: Fiber.Fiber<void, never> | null = null;
  let reconnectAttempt = 0;
  let disposed = false;
  let desiredState: StoredCollabState | null = null;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const cancelReconnect = () => {
    if (reconnectFiber) {
      const f = reconnectFiber;
      reconnectFiber = null;
      runFork(Fiber.interrupt(f));
    }
  };

  const closeRealtimeSocket = () => {
    cancelReconnect();
    realtimeWsKey = null;
    if (realtimeWs) {
      const ws = realtimeWs;
      realtimeWs = null;
      try {
        ws.close();
      } catch {
        // ignore close error
      }
    }
  };

  const toWsUrl = (httpUrl: string, token: string): string => {
    const wsBase = httpUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    return `${wsBase}/v1/ws?token=${encodeURIComponent(token)}`;
  };

  const openRealtimeSocket = (state: StoredCollabState) => {
    if (disposed || typeof globalThis.WebSocket === "undefined") return;
    desiredState = state;
    const key = `${state.serverUrl}|${state.sessionToken}`;
    if (
      realtimeWs &&
      realtimeWsKey === key &&
      (realtimeWs.readyState === globalThis.WebSocket.OPEN ||
        realtimeWs.readyState === globalThis.WebSocket.CONNECTING)
    ) {
      return;
    }
    closeRealtimeSocket();
    realtimeWsKey = key;
    try {
      const ws = new globalThis.WebSocket(toWsUrl(state.serverUrl, state.sessionToken));
      realtimeWs = ws;
      ws.addEventListener("open", () => {
        reconnectAttempt = 0;
      });
      ws.addEventListener("message", (msgEvent) => {
        try {
          const text = typeof msgEvent.data === "string" ? msgEvent.data : String(msgEvent.data);
          const parsed = JSON.parse(text) as {
            readonly type?: unknown;
            readonly threadId?: unknown;
            readonly actorId?: unknown;
            readonly timestamp?: unknown;
          };
          if (typeof parsed.type !== "string" || parsed.type === "connected") return;
          const event: CollabRealtimeEvent = {
            type: parsed.type,
            ...(typeof parsed.threadId === "string" ? { threadId: parsed.threadId } : {}),
            ...(typeof parsed.actorId === "string" ? { actorId: parsed.actorId } : {}),
            timestamp:
              typeof parsed.timestamp === "string"
                ? parsed.timestamp
                : DateTime.formatIso(DateTime.nowUnsafe()),
          };
          PubSub.publishUnsafe(eventPubSub, event);
        } catch {
          // ignore malformed frames
        }
      });
      const scheduleReconnect = () => {
        if (realtimeWs === ws) {
          realtimeWs = null;
          realtimeWsKey = null;
        }
        if (disposed || !desiredState || reconnectFiber) return;
        const delayMs = Math.min(15_000, 1500 * 2 ** Math.min(reconnectAttempt, 4));
        reconnectAttempt += 1;
        const target = desiredState;
        reconnectFiber = runFork(
          Effect.sleep(Duration.millis(delayMs)).pipe(
            Effect.andThen(
              Effect.promise(async () => {
                if (disposed || desiredState !== target) return null;
                if (reconnectAttempt >= 2) {
                  const freshToken = await refreshExpiredSession(target);
                  if (freshToken && !disposed && desiredState === target) {
                    return { ...target, sessionToken: freshToken };
                  }
                }
                return target;
              }),
            ),
            Effect.flatMap((nextTarget) => {
              reconnectFiber = null;
              if (!nextTarget || disposed) return Effect.void;
              if (nextTarget.sessionToken !== target.sessionToken) {
                return saveState(nextTarget).pipe(
                  Effect.orElseSucceed(() => undefined),
                  Effect.andThen(
                    Effect.sync(() => {
                      openRealtimeSocket(nextTarget);
                    }),
                  ),
                );
              }
              return Effect.sync(() => {
                if (!disposed && desiredState === target) {
                  openRealtimeSocket(target);
                }
              });
            }),
          ),
        );
      };
      ws.addEventListener("close", scheduleReconnect);
      ws.addEventListener("error", scheduleReconnect);
    } catch {
      // ignore invalid URL; next state update will retry
    }
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      disposed = true;
      desiredState = null;
      closeRealtimeSocket();
    }),
  );

  const saveState = (nextState: StoredCollabState): Effect.Effect<void, CollabClientError> =>
    secretStore
      .set(COLLAB_SECRET_KEY, Buffer.from(JSON.stringify(nextState), "utf8"))
      .pipe(
        Effect.mapError(
          (cause) => new CollabClientError({ code: "crypto_error", detail: String(cause) }),
        ),
      );

  const loadState = (): Effect.Effect<StoredCollabState | null, CollabClientError> =>
    secretStore.get(COLLAB_SECRET_KEY).pipe(
      Effect.map((opt) => {
        if (Option.isNone(opt)) return null;
        try {
          return JSON.parse(Buffer.from(opt.value).toString("utf8")) as StoredCollabState;
        } catch {
          return null;
        }
      }),
      Effect.mapError(
        (cause) => new CollabClientError({ code: "crypto_error", detail: String(cause) }),
      ),
    );

  const requireState = (): Effect.Effect<StoredCollabState, CollabClientError> =>
    loadState().pipe(
      Effect.filterOrFail(
        (state): state is StoredCollabState => state !== null,
        () =>
          new CollabClientError({
            code: "not_connected",
            detail: "Not connected to a Harpia Collab Server. Configure it in Settings -> Collab.",
          }),
      ),
    );

  const toSnapshot = (state: StoredCollabState | null): CollabStatusSnapshot => ({
    connected: state !== null,
    serverUrl: state?.serverUrl ?? null,
    userId: state?.userId ?? null,
    displayName: state?.displayName ?? null,
    role: state?.role ?? null,
    keyId: state?.keyBundle.keyId ?? null,
    pqcAlgorithm: isNativePqcSupported()
      ? "X25519 + ML-KEM-768 / Ed25519 + ML-DSA-65"
      : "X25519 / Ed25519",
  });

  const unwrapRoomKey = (state: StoredCollabState, keyEnvelopeJson: string): string => {
    const envelope = JSON.parse(keyEnvelopeJson) as HybridEncryptedEnvelopeV2;
    return decryptHybridV2(state.keyBundle, envelope, "collab:room-key");
  };

  const unwrapRoomKeyEffect = (state: StoredCollabState, keyEnvelopeJson: string) =>
    Effect.try({
      try: () => unwrapRoomKey(state, keyEnvelopeJson),
      catch: (cause) =>
        new CollabClientError({
          code: "crypto_error",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });

  const encryptRoomBlobEffect = (roomKeyB64: string, plaintext: string, aad: string) =>
    Effect.try({
      try: () => encryptRoomBlob(roomKeyB64, plaintext, aad),
      catch: (cause) =>
        new CollabClientError({
          code: "crypto_error",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });

  const encryptForRecipientEffect = (
    recipient: {
      readonly keyId: string;
      readonly x25519PublicKeyDer: string;
      readonly mlKem768PublicKeyDer: string;
    },
    plaintext: string,
    aad: string,
  ) =>
    Effect.try({
      try: () => encryptHybridV2ForRecipient(recipient, plaintext, aad),
      catch: (cause) =>
        new CollabClientError({
          code: "crypto_error",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });

  const refreshExpiredSession = async (state: StoredCollabState): Promise<string | null> => {
    try {
      const ch = await collabFetchJson<{ challengeId: string; nonce: string }>(
        `${state.serverUrl}/v1/auth/challenge`,
        {
          method: "POST",
          body: JSON.stringify({ userId: state.userId }),
        },
      );
      const sigs = signAuthChallenge(state.keyBundle, state.userId, ch.nonce);
      const verified = await collabFetchJson<{ sessionToken: string }>(
        `${state.serverUrl}/v1/auth/verify`,
        {
          method: "POST",
          body: JSON.stringify({
            challengeId: ch.challengeId,
            ed25519Sig: sigs.ed25519Sig,
            ...(sigs.mlDsa65Sig ? { mlDsa65Sig: sigs.mlDsa65Sig } : {}),
          }),
        },
      );
      return verified.sessionToken;
    } catch {
      return null;
    }
  };

  const authedFetchJson = Effect.fn("CollabClientService.authedFetchJson")(function* <T>(
    state: StoredCollabState,
    path: string,
    init: { readonly method: string; readonly body?: string },
    errorCode: CollabClientError["code"] = "network_error",
  ) {
    const currentState = (yield* loadState()) ?? state;
    let renewedToken: string | null = null;
    const result = yield* Effect.tryPromise({
      try: () =>
        collabFetchJson<T>(`${currentState.serverUrl}${path}`, {
          ...init,
          bearer: currentState.sessionToken,
          onUnauthorized: async () => {
            renewedToken = await refreshExpiredSession(currentState);
            return renewedToken;
          },
        }),
      catch: (cause) =>
        new CollabClientError({
          code: errorCode,
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (renewedToken) {
      const refreshedState = { ...currentState, sessionToken: renewedToken };
      yield* saveState(refreshedState);
      openRealtimeSocket(refreshedState);
    }
    return result;
  });

  const fetchRawThread = Effect.fn("CollabClientService.fetchRawThread")(function* (
    state: StoredCollabState,
    threadId: string,
  ) {
    return yield* authedFetchJson<{
      thread: {
        threadId: string;
        createdBy: string;
        createdAt: string;
        updatedAt: string;
        encryptedMetaJson: string;
        keyEnvelopeJson: string;
        memberCount: number;
        revisionCount: number;
        openPinCount: number;
      };
      members: Array<CollabMember>;
      revisions: Array<{
        revisionId: string;
        threadId: string;
        revisionNumber: number;
        domain: "ui" | "db";
        authorId: string;
        createdAt: string;
        encryptedPayloadJson: string;
      }>;
      messages: Array<{
        messageId: string;
        threadId: string;
        authorId: string;
        createdAt: string;
        encryptedBodyJson: string;
      }>;
      pins: Array<{
        pinId: string;
        threadId: string;
        revisionId: string;
        authorId: string;
        status: "open" | "resolved";
        createdAt: string;
        updatedAt: string;
        encryptedPinJson: string;
        replies: Array<{
          replyId: string;
          authorId: string;
          createdAt: string;
          encryptedBodyJson: string;
        }>;
      }>;
      verdicts: Array<{
        verdictId: string;
        threadId: string;
        revisionId: string;
        authorId: string;
        updatedAt: string;
        encryptedVerdictJson: string;
      }>;
    }>(state, `/v1/threads/${encodeURIComponent(threadId)}`, { method: "GET" });
  });

  const status = Effect.fn("CollabClientService.status")(function* () {
    return toSnapshot(yield* loadState());
  });

  const connect = Effect.fn("CollabClientService.connect")(function* (input: CollabConnectInput) {
    const parsedInvite = parseInviteInput(input.token);
    const serverUrl = normalizeServerUrl(parsedInvite.serverUrl ?? input.serverUrl);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const keyBundle = generateHybridKeyBundle(nowIso);
    if (!keyBundle.mlKem768PublicKeyDer) {
      return yield* new CollabClientError({
        code: "crypto_error",
        detail: "ML-KEM-768 PQC support is required for Harpia Collab Server.",
      });
    }

    const endpoint = input.mode === "bootstrap" ? "/v1/auth/bootstrap" : "/v1/auth/register";
    const bodyPayload =
      input.mode === "bootstrap"
        ? {
            bootstrapToken: parsedInvite.token,
            displayName: input.displayName.trim(),
            keyId: keyBundle.keyId,
            ed25519PublicKeyDer: keyBundle.ed25519PublicKeyDer,
            mlDsa65PublicKeyDer: keyBundle.mlDsa65PublicKeyDer ?? null,
            x25519PublicKeyDer: keyBundle.x25519PublicKeyDer,
            mlKem768PublicKeyDer: keyBundle.mlKem768PublicKeyDer,
          }
        : {
            inviteToken: parsedInvite.token,
            displayName: input.displayName.trim(),
            keyId: keyBundle.keyId,
            ed25519PublicKeyDer: keyBundle.ed25519PublicKeyDer,
            mlDsa65PublicKeyDer: keyBundle.mlDsa65PublicKeyDer ?? null,
            x25519PublicKeyDer: keyBundle.x25519PublicKeyDer,
            mlKem768PublicKeyDer: keyBundle.mlKem768PublicKeyDer,
          };

    const res = yield* Effect.tryPromise({
      try: () =>
        collabFetchJson<{ user: CollabMember; sessionToken: string }>(`${serverUrl}${endpoint}`, {
          method: "POST",
          body: JSON.stringify(bodyPayload),
        }),
      catch: (cause) =>
        new CollabClientError({
          code: "auth_error",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    const nextState: StoredCollabState = {
      serverUrl,
      userId: res.user.userId,
      displayName: res.user.displayName,
      role: res.user.role,
      sessionToken: res.sessionToken,
      keyBundle,
    };
    yield* saveState(nextState);
    openRealtimeSocket(nextState);
    return toSnapshot(nextState);
  });

  const disconnect = Effect.fn("CollabClientService.disconnect")(function* () {
    desiredState = null;
    closeRealtimeSocket();
    yield* secretStore
      .remove(COLLAB_SECRET_KEY)
      .pipe(
        Effect.mapError(
          (cause) => new CollabClientError({ code: "crypto_error", detail: String(cause) }),
        ),
      );
    return toSnapshot(null);
  });

  const exportBackupKey = Effect.fn("CollabClientService.exportBackupKey")(function* () {
    const state = yield* requireState();
    const exportedAt = DateTime.formatIso(yield* DateTime.now);
    const slug =
      state.displayName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "identity";
    return {
      backupKey: encodeCollabBackupKey(state),
      serverUrl: state.serverUrl,
      userId: state.userId,
      displayName: state.displayName,
      role: state.role,
      keyId: state.keyBundle.keyId,
      exportedAt,
      suggestedFilename: `harpia-collab-backup-${slug}-${state.role}.harpia-collab-key`,
    };
  });

  const restoreBackupKey = Effect.fn("CollabClientService.restoreBackupKey")(function* (
    input: CollabRestoreBackupKeyInput,
  ) {
    const payload = yield* Effect.try({
      try: () => decodeCollabBackupKey(input.backupKey),
      catch: (cause) =>
        new CollabClientError({
          code: "invalid_request",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const serverUrl = normalizeServerUrl(
      input.serverUrlOverride?.trim() ? input.serverUrlOverride : payload.serverUrl,
    );

    const candidateState: StoredCollabState = {
      serverUrl,
      userId: payload.userId,
      displayName: payload.displayName,
      role: payload.role,
      sessionToken: "",
      keyBundle: payload.keyBundle,
    };

    const sessionToken = yield* Effect.tryPromise({
      try: async () => {
        const ch = await collabFetchJson<{ challengeId: string; nonce: string }>(
          `${serverUrl}/v1/auth/challenge`,
          {
            method: "POST",
            body: JSON.stringify({ userId: candidateState.userId }),
          },
        );
        const sigs = signAuthChallenge(candidateState.keyBundle, candidateState.userId, ch.nonce);
        const verified = await collabFetchJson<{ sessionToken: string }>(
          `${serverUrl}/v1/auth/verify`,
          {
            method: "POST",
            body: JSON.stringify({
              challengeId: ch.challengeId,
              ed25519Sig: sigs.ed25519Sig,
              ...(sigs.mlDsa65Sig ? { mlDsa65Sig: sigs.mlDsa65Sig } : {}),
            }),
          },
        );
        return verified.sessionToken;
      },
      catch: (cause) =>
        new CollabClientError({
          code: "auth_error",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    const me = yield* Effect.tryPromise({
      try: () =>
        collabFetchJson<{ user: { userId: string; displayName: string; role: CollabRole } }>(
          `${serverUrl}/v1/me`,
          { method: "GET", bearer: sessionToken },
        ),
      catch: (cause) =>
        new CollabClientError({
          code: "auth_error",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    const restoredState: StoredCollabState = {
      serverUrl,
      userId: me.user.userId,
      displayName: me.user.displayName,
      role: me.user.role,
      sessionToken,
      keyBundle: payload.keyBundle,
    };
    yield* saveState(restoredState);
    openRealtimeSocket(restoredState);
    return toSnapshot(restoredState);
  });

  const listMembers = Effect.fn("CollabClientService.listMembers")(function* () {
    const state = yield* requireState();
    const res = yield* authedFetchJson<{ members: Array<CollabMember> }>(state, "/v1/members", {
      method: "GET",
    });
    return res.members;
  });

  const createInvite = Effect.fn("CollabClientService.createInvite")(function* (
    input: CollabCreateInviteInput,
  ) {
    const state = yield* requireState();
    const res = yield* authedFetchJson<{ invite: CollabInvite; token: string }>(
      state,
      "/v1/admin/invites",
      { method: "POST", body: JSON.stringify(input) },
      "auth_error",
    );
    const inviteUri = `harpia-collab://invite?server=${encodeURIComponent(state.serverUrl)}&token=${encodeURIComponent(res.token)}`;
    return { invite: res.invite, token: res.token, inviteUri };
  });

  const listInvites = Effect.fn("CollabClientService.listInvites")(function* () {
    const state = yield* requireState();
    const res = yield* authedFetchJson<{ invites: Array<CollabInvite> }>(
      state,
      "/v1/admin/invites",
      { method: "GET" },
      "auth_error",
    );
    return res.invites;
  });

  const revokeInvite = Effect.fn("CollabClientService.revokeInvite")(function* (inviteId: string) {
    const state = yield* requireState();
    const res = yield* authedFetchJson<{ ok: boolean }>(
      state,
      `/v1/admin/invites/${encodeURIComponent(inviteId)}`,
      { method: "DELETE" },
      "auth_error",
    );
    return res.ok;
  });

  const revokeMember = Effect.fn("CollabClientService.revokeMember")(function* (userId: string) {
    const state = yield* requireState();
    const res = yield* authedFetchJson<{ ok: boolean }>(
      state,
      `/v1/admin/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
      "auth_error",
    );
    return res.ok;
  });

  const tryDecryptThreadSummary = (
    state: StoredCollabState,
    raw: {
      readonly threadId: string;
      readonly createdBy: string;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly encryptedMetaJson: string;
      readonly keyEnvelopeJson: string;
      readonly memberCount: number;
      readonly revisionCount: number;
      readonly openPinCount: number;
    },
  ): CollabThreadSummary | null => {
    try {
      const roomKey = unwrapRoomKey(state, raw.keyEnvelopeJson);
      const meta = JSON.parse(
        decryptRoomBlob(
          roomKey,
          JSON.parse(raw.encryptedMetaJson) as RoomEncryptedBlob,
          "collab:thread:meta",
        ),
      ) as { title?: string; description?: string };
      return {
        threadId: raw.threadId,
        title: meta.title ?? "Untitled Collab Thread",
        description: meta.description ?? "",
        createdBy: raw.createdBy,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        memberCount: raw.memberCount,
        revisionCount: raw.revisionCount,
        openPinCount: raw.openPinCount,
      };
    } catch {
      return null;
    }
  };

  const listThreads = Effect.fn("CollabClientService.listThreads")(function* () {
    const state = yield* requireState();
    const res = yield* authedFetchJson<{
      threads: Array<{
        threadId: string;
        createdBy: string;
        createdAt: string;
        updatedAt: string;
        encryptedMetaJson: string;
        keyEnvelopeJson: string;
        memberCount: number;
        revisionCount: number;
        openPinCount: number;
      }>;
    }>(state, "/v1/threads", { method: "GET" });

    const out: Array<CollabThreadSummary> = [];
    for (const raw of res.threads) {
      const summary = tryDecryptThreadSummary(state, raw);
      if (summary) out.push(summary);
    }
    return out;
  });

  const createThread = Effect.fn("CollabClientService.createThread")(function* (
    input: CollabCreateThreadInput,
  ) {
    const state = yield* requireState();
    const allMembers = yield* listMembers();
    const memberSet = new Set<string>([state.userId, ...(input.memberUserIds ?? [])]);
    const roomKeyB64 = generateRoomKeyB64();
    const encryptedMeta = yield* encryptRoomBlobEffect(
      roomKeyB64,
      JSON.stringify({ title: input.title.trim(), description: input.description?.trim() ?? "" }),
      "collab:thread:meta",
    );

    const memberKeyEnvelopes: Array<{ readonly userId: string; readonly keyEnvelopeJson: string }> =
      [];
    for (const member of allMembers) {
      if (!memberSet.has(member.userId)) continue;
      const env = yield* encryptForRecipientEffect(
        {
          keyId: member.keyId,
          x25519PublicKeyDer: member.x25519PublicKeyDer,
          mlKem768PublicKeyDer: member.mlKem768PublicKeyDer,
        },
        roomKeyB64,
        "collab:room-key",
      );
      memberKeyEnvelopes.push({ userId: member.userId, keyEnvelopeJson: JSON.stringify(env) });
    }

    const res = yield* authedFetchJson<{ threadId: string }>(state, "/v1/threads", {
      method: "POST",
      body: JSON.stringify({
        encryptedMetaJson: JSON.stringify(encryptedMeta),
        memberKeyEnvelopes,
      }),
    });

    const now = DateTime.formatIso(yield* DateTime.now);
    return {
      threadId: res.threadId,
      title: input.title.trim(),
      description: input.description?.trim() ?? "",
      createdBy: state.userId,
      createdAt: now,
      updatedAt: now,
      memberCount: memberKeyEnvelopes.length,
      revisionCount: 0,
      openPinCount: 0,
    };
  });

  const addMember = Effect.fn("CollabClientService.addMember")(function* (
    input: CollabAddMemberInput,
  ) {
    const state = yield* requireState();
    const raw = yield* fetchRawThread(state, input.threadId);
    const roomKey = yield* unwrapRoomKeyEffect(state, raw.thread.keyEnvelopeJson);
    const allMembers = yield* listMembers();
    const target = allMembers.find((m) => m.userId === input.userId);
    if (!target) {
      return yield* new CollabClientError({
        code: "invalid_request",
        detail: `Member ${input.userId} not found.`,
      });
    }
    const env = yield* encryptForRecipientEffect(
      {
        keyId: target.keyId,
        x25519PublicKeyDer: target.x25519PublicKeyDer,
        mlKem768PublicKeyDer: target.mlKem768PublicKeyDer,
      },
      roomKey,
      "collab:room-key",
    );
    yield* authedFetchJson<{ ok: boolean }>(
      state,
      `/v1/threads/${encodeURIComponent(input.threadId)}/members`,
      {
        method: "POST",
        body: JSON.stringify({
          userId: target.userId,
          keyEnvelopeJson: JSON.stringify(env),
        }),
      },
    );
    return true;
  });

  const safeDecryptJson = <T>(roomKey: string, encryptedJson: string, aad: string): T | null => {
    try {
      return JSON.parse(
        decryptRoomBlob(roomKey, JSON.parse(encryptedJson) as RoomEncryptedBlob, aad),
      ) as T;
    } catch {
      return null;
    }
  };

  const getThread = Effect.fn("CollabClientService.getThread")(function* (threadId: string) {
    const state = yield* requireState();
    const raw = yield* fetchRawThread(state, threadId);
    const roomKey = yield* unwrapRoomKeyEffect(state, raw.thread.keyEnvelopeJson);
    const memberNameById = new Map(raw.members.map((m) => [m.userId, m.displayName]));

    const meta = safeDecryptJson<{ title?: string; description?: string }>(
      roomKey,
      raw.thread.encryptedMetaJson,
      "collab:thread:meta",
    ) ?? { title: "Encrypted Thread" };

    const revisions: Array<CollabRevision> = [];
    for (const rev of raw.revisions) {
      const payload = safeDecryptJson<{
        title?: string;
        note?: string;
        uiManifest?: StudioUiManifest;
        uiVariantHtmlById?: Record<string, string>;
        dbManifest?: StudioDbManifest;
      }>(roomKey, rev.encryptedPayloadJson, `collab:revision:${threadId}`);
      if (!payload) continue;
      revisions.push({
        revisionId: rev.revisionId,
        threadId: rev.threadId,
        revisionNumber: rev.revisionNumber,
        domain: rev.domain,
        authorId: rev.authorId,
        authorName: memberNameById.get(rev.authorId) ?? rev.authorId,
        title: payload.title ?? `Revision r${rev.revisionNumber}`,
        ...(payload.note ? { note: payload.note } : {}),
        createdAt: rev.createdAt,
        ...(payload.uiManifest ? { uiManifest: payload.uiManifest } : {}),
        ...(payload.uiVariantHtmlById ? { uiVariantHtmlById: payload.uiVariantHtmlById } : {}),
        ...(payload.dbManifest ? { dbManifest: payload.dbManifest } : {}),
      });
    }

    const messages: Array<CollabMessage> = [];
    for (const m of raw.messages) {
      const body = safeDecryptJson<{ body: string }>(
        roomKey,
        m.encryptedBodyJson,
        `collab:message:${threadId}`,
      );
      if (!body) continue;
      messages.push({
        messageId: m.messageId,
        threadId: m.threadId,
        authorId: m.authorId,
        authorName: memberNameById.get(m.authorId) ?? m.authorId,
        body: body.body,
        createdAt: m.createdAt,
      });
    }

    const pins: Array<CollabSpatialPin> = [];
    for (const p of raw.pins) {
      const data = safeDecryptJson<{
        target: CollabSpatialPin["target"];
        comment: string;
        forkedAgentThreadId?: string | null;
      }>(roomKey, p.encryptedPinJson, `collab:pin:${threadId}`);
      if (!data) continue;
      const replies: Array<CollabSpatialPin["replies"][number]> = [];
      for (const r of p.replies) {
        const rb = safeDecryptJson<{ body: string }>(
          roomKey,
          r.encryptedBodyJson,
          `collab:pin-reply:${threadId}`,
        );
        if (!rb) continue;
        replies.push({
          replyId: r.replyId,
          authorId: r.authorId,
          authorName: memberNameById.get(r.authorId) ?? r.authorId,
          body: rb.body,
          createdAt: r.createdAt,
        });
      }
      pins.push({
        pinId: p.pinId,
        threadId: p.threadId,
        revisionId: p.revisionId,
        authorId: p.authorId,
        authorName: memberNameById.get(p.authorId) ?? p.authorId,
        status: p.status,
        target: data.target,
        comment: data.comment,
        ...(data.forkedAgentThreadId !== undefined
          ? { forkedAgentThreadId: data.forkedAgentThreadId }
          : {}),
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        replies,
      });
    }

    const verdicts: Array<CollabVerdict> = [];
    for (const v of raw.verdicts) {
      const vd = safeDecryptJson<{ verdict: CollabVerdict["verdict"]; note?: string }>(
        roomKey,
        v.encryptedVerdictJson,
        `collab:verdict:${threadId}`,
      );
      if (!vd) continue;
      verdicts.push({
        verdictId: v.verdictId,
        threadId: v.threadId,
        revisionId: v.revisionId,
        authorId: v.authorId,
        authorName: memberNameById.get(v.authorId) ?? v.authorId,
        verdict: vd.verdict,
        ...(vd.note ? { note: vd.note } : {}),
        updatedAt: v.updatedAt,
      });
    }

    return {
      thread: {
        threadId: raw.thread.threadId,
        title: meta.title ?? "Untitled Collab Thread",
        description: meta.description ?? "",
        createdBy: raw.thread.createdBy,
        createdAt: raw.thread.createdAt,
        updatedAt: raw.thread.updatedAt,
        memberCount: raw.thread.memberCount,
        revisionCount: raw.thread.revisionCount,
        openPinCount: raw.thread.openPinCount,
      },
      members: raw.members,
      revisions,
      messages,
      pins,
      verdicts,
    };
  });

  const publishRevision = Effect.fn("CollabClientService.publishRevision")(function* (
    input: CollabPublishRevisionInput,
  ) {
    const state = yield* requireState();
    const raw = yield* fetchRawThread(state, input.threadId);
    const roomKey = yield* unwrapRoomKeyEffect(state, raw.thread.keyEnvelopeJson);

    let uiManifest = input.uiManifest;
    let uiVariantHtmlById = input.uiVariantHtmlById;
    let dbManifest = input.dbManifest;

    if (input.manifestAttachmentId && !uiManifest && !dbManifest) {
      const abs = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment: {
          type: "file",
          id: input.manifestAttachmentId,
          name: `${input.manifestAttachmentId}.json`,
          mimeType: "application/json",
          sizeBytes: 0,
        },
      });
      if (!abs || !NodeFS.existsSync(abs)) {
        return yield* new CollabClientError({
          code: "invalid_request",
          detail: `Studio manifest attachment not found: ${input.manifestAttachmentId}`,
        });
      }
      const parsedDoc = yield* Effect.try({
        try: () => JSON.parse(NodeFS.readFileSync(abs, "utf8")) as unknown,
        catch: (cause) =>
          new CollabClientError({
            code: "invalid_request",
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      if (typeof parsedDoc !== "object" || parsedDoc === null || !("domain" in parsedDoc)) {
        return yield* new CollabClientError({
          code: "invalid_request",
          detail: "Studio manifest attachment is not a valid manifest object.",
        });
      }
      const doc = parsedDoc as StudioArtifactDocument;
      if (doc.domain !== input.domain) {
        return yield* new CollabClientError({
          code: "invalid_request",
          detail: `Manifest domain '${String(doc.domain)}' does not match requested domain '${input.domain}'.`,
        });
      }
      if (doc.domain === "ui") {
        if (!Array.isArray(doc.variants)) {
          return yield* new CollabClientError({
            code: "invalid_request",
            detail: "UI studio manifest is missing a valid variants array.",
          });
        }
        uiManifest = doc;
        const htmlMap: Record<string, string> = {};
        for (const variant of doc.variants) {
          const vAbs = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment: {
              type: "file",
              id: variant.attachmentId,
              name: `${variant.attachmentId}.html`,
              mimeType: "text/html",
              sizeBytes: 0,
            },
          });
          if (vAbs && NodeFS.existsSync(vAbs)) {
            htmlMap[variant.id] = yield* Effect.try({
              try: () => NodeFS.readFileSync(vAbs, "utf8"),
              catch: (cause) =>
                new CollabClientError({
                  code: "invalid_request",
                  detail: cause instanceof Error ? cause.message : String(cause),
                }),
            });
          }
        }
        uiVariantHtmlById = htmlMap;
      } else {
        dbManifest = doc;
      }
    }

    const encrypted = yield* encryptRoomBlobEffect(
      roomKey,
      JSON.stringify({
        title: input.title,
        ...(input.note ? { note: input.note } : {}),
        ...(uiManifest ? { uiManifest } : {}),
        ...(uiVariantHtmlById ? { uiVariantHtmlById } : {}),
        ...(dbManifest ? { dbManifest } : {}),
      }),
      `collab:revision:${input.threadId}`,
    );

    const res = yield* authedFetchJson<{
      revision: {
        revisionId: string;
        threadId: string;
        revisionNumber: number;
        domain: "ui" | "db";
        authorId: string;
        createdAt: string;
      };
    }>(state, `/v1/threads/${encodeURIComponent(input.threadId)}/revisions`, {
      method: "POST",
      body: JSON.stringify({
        domain: input.domain,
        encryptedPayloadJson: JSON.stringify(encrypted),
      }),
    });

    return {
      revisionId: res.revision.revisionId,
      threadId: res.revision.threadId,
      revisionNumber: res.revision.revisionNumber,
      domain: res.revision.domain,
      authorId: state.userId,
      authorName: state.displayName,
      title: input.title,
      ...(input.note ? { note: input.note } : {}),
      createdAt: res.revision.createdAt,
      ...(uiManifest ? { uiManifest } : {}),
      ...(uiVariantHtmlById ? { uiVariantHtmlById } : {}),
      ...(dbManifest ? { dbManifest } : {}),
    };
  });

  const sendMessage = Effect.fn("CollabClientService.sendMessage")(function* (
    input: CollabSendMessageInput,
  ) {
    const state = yield* requireState();
    const raw = yield* fetchRawThread(state, input.threadId);
    const roomKey = yield* unwrapRoomKeyEffect(state, raw.thread.keyEnvelopeJson);
    const encrypted = yield* encryptRoomBlobEffect(
      roomKey,
      JSON.stringify({ body: input.body }),
      `collab:message:${input.threadId}`,
    );
    const res = yield* authedFetchJson<{
      message: { messageId: string; threadId: string; authorId: string; createdAt: string };
    }>(state, `/v1/threads/${encodeURIComponent(input.threadId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ encryptedBodyJson: JSON.stringify(encrypted) }),
    });
    return {
      messageId: res.message.messageId,
      threadId: res.message.threadId,
      authorId: state.userId,
      authorName: state.displayName,
      body: input.body,
      createdAt: res.message.createdAt,
    };
  });

  const createPin = Effect.fn("CollabClientService.createPin")(function* (
    input: CollabCreatePinInput,
  ) {
    const state = yield* requireState();
    const raw = yield* fetchRawThread(state, input.threadId);
    const roomKey = yield* unwrapRoomKeyEffect(state, raw.thread.keyEnvelopeJson);
    const encrypted = yield* encryptRoomBlobEffect(
      roomKey,
      JSON.stringify({
        target: input.target,
        comment: input.comment,
        ...(input.forkedAgentThreadId ? { forkedAgentThreadId: input.forkedAgentThreadId } : {}),
      }),
      `collab:pin:${input.threadId}`,
    );
    const res = yield* authedFetchJson<{
      pin: {
        pinId: string;
        threadId: string;
        revisionId: string;
        status: "open" | "resolved";
        createdAt: string;
        updatedAt: string;
      };
    }>(state, `/v1/threads/${encodeURIComponent(input.threadId)}/pins`, {
      method: "POST",
      body: JSON.stringify({
        revisionId: input.revisionId,
        encryptedPinJson: JSON.stringify(encrypted),
      }),
    });
    return {
      pinId: res.pin.pinId,
      threadId: res.pin.threadId,
      revisionId: res.pin.revisionId,
      authorId: state.userId,
      authorName: state.displayName,
      status: res.pin.status,
      target: input.target,
      comment: input.comment,
      ...(input.forkedAgentThreadId ? { forkedAgentThreadId: input.forkedAgentThreadId } : {}),
      createdAt: res.pin.createdAt,
      updatedAt: res.pin.updatedAt,
      replies: [],
    };
  });

  const replyPin = Effect.fn("CollabClientService.replyPin")(function* (
    input: CollabReplyPinInput,
  ) {
    const state = yield* requireState();
    const raw = yield* fetchRawThread(state, input.threadId);
    const roomKey = yield* unwrapRoomKeyEffect(state, raw.thread.keyEnvelopeJson);
    const encrypted = yield* encryptRoomBlobEffect(
      roomKey,
      JSON.stringify({ body: input.body }),
      `collab:pin-reply:${input.threadId}`,
    );
    yield* authedFetchJson<{ reply: unknown }>(
      state,
      `/v1/threads/${encodeURIComponent(input.threadId)}/pins/${encodeURIComponent(input.pinId)}/replies`,
      {
        method: "POST",
        body: JSON.stringify({ encryptedBodyJson: JSON.stringify(encrypted) }),
      },
    );
    return true;
  });

  const setPinStatus = Effect.fn("CollabClientService.setPinStatus")(function* (
    input: CollabSetPinStatusInput,
  ) {
    const state = yield* requireState();
    const res = yield* authedFetchJson<{ ok: boolean }>(
      state,
      `/v1/threads/${encodeURIComponent(input.threadId)}/pins/${encodeURIComponent(input.pinId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ status: input.status }),
      },
    );
    return res.ok;
  });

  const setVerdict = Effect.fn("CollabClientService.setVerdict")(function* (
    input: CollabSetVerdictInput,
  ) {
    const state = yield* requireState();
    const raw = yield* fetchRawThread(state, input.threadId);
    const roomKey = yield* unwrapRoomKeyEffect(state, raw.thread.keyEnvelopeJson);
    const encrypted = yield* encryptRoomBlobEffect(
      roomKey,
      JSON.stringify({ verdict: input.verdict, ...(input.note ? { note: input.note } : {}) }),
      `collab:verdict:${input.threadId}`,
    );
    const res = yield* authedFetchJson<{
      verdict: { verdictId: string; updatedAt: string };
    }>(state, `/v1/threads/${encodeURIComponent(input.threadId)}/verdicts`, {
      method: "POST",
      body: JSON.stringify({
        revisionId: input.revisionId,
        encryptedVerdictJson: JSON.stringify(encrypted),
      }),
    });
    return {
      verdictId: res.verdict.verdictId,
      threadId: input.threadId,
      revisionId: input.revisionId,
      authorId: state.userId,
      authorName: state.displayName,
      verdict: input.verdict,
      ...(input.note ? { note: input.note } : {}),
      updatedAt: res.verdict.updatedAt,
    };
  });

  const updateServerUrl = Effect.fn("CollabClientService.updateServerUrl")(function* (
    nextUrl: string,
  ) {
    const state = yield* loadState();
    if (!state) return toSnapshot(null);
    const updated: StoredCollabState = { ...state, serverUrl: normalizeServerUrl(nextUrl) };
    yield* saveState(updated);
    openRealtimeSocket(updated);
    return toSnapshot(updated);
  });

  const subscribeEvents = (): Stream.Stream<CollabRealtimeEvent> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const state = yield* loadState().pipe(Effect.orElseSucceed(() => null));
        if (state) {
          openRealtimeSocket(state);
        }
        return Stream.fromPubSub(eventPubSub);
      }),
    );

  return CollabClientService.of({
    status,
    connect,
    disconnect,
    exportBackupKey,
    restoreBackupKey,
    updateServerUrl,
    listMembers,
    createInvite,
    listInvites,
    revokeInvite,
    revokeMember,
    listThreads,
    createThread,
    addMember,
    getThread,
    publishRevision,
    sendMessage,
    createPin,
    replyPin,
    setPinStatus,
    setVerdict,
    subscribeEvents,
  });
});

export const CollabClientServiceLive = Layer.effect(CollabClientService, make);
