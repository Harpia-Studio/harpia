// oxlint-disable effecttsgo/node-builtin-import -- Standalone zero-knowledge Harpia Collab relay server (HTTP + WebSocket).
/* oxlint-disable effecttsgo/global-date -- Standalone non-Effect relay server uses native JS Date for HTTP responses. */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

import { CollabOtaManager, type OtaManagerOptions } from "./ota.ts";
import { CollabSqliteStore, type CollabUserRecord } from "./store.ts";

const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8 MB for encrypted UI Studio multi-variant revisions

export interface CollabServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly dbPath: string;
  readonly bootstrapToken?: string;
  readonly forceRotateBootstrapIfNoUsers?: boolean;
  readonly onLog?: (line: string) => void;
  readonly ota?: OtaManagerOptions;
}

export interface RunningCollabServer {
  readonly url: string;
  readonly port: number;
  readonly bootstrapToken: string | null;
  readonly store: CollabSqliteStore;
  readonly ota: CollabOtaManager;
  readonly close: () => Promise<void>;
}

function sendJson(res: NodeHttp.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: NodeHttp.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Array<Buffer> = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Payload exceeds 8 MB limit.");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected JSON object body.");
  }
  return parsed as Record<string, unknown>;
}

function readBearer(req: NodeHttp.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function verifyHybridChallengeSignature(
  user: CollabUserRecord,
  nonce: string,
  ed25519SigB64: string,
  mlDsa65SigB64?: string,
): boolean {
  const payload = Buffer.from(`harpia-collab-auth:${user.userId}:${nonce}`, "utf8");
  try {
    const edPub = NodeCrypto.createPublicKey({
      key: Buffer.from(user.ed25519PublicKeyDer, "base64"),
      format: "der",
      type: "spki",
    });
    const edOk = NodeCrypto.verify(null, payload, edPub, Buffer.from(ed25519SigB64, "base64"));
    if (!edOk) return false;
    if (user.mlDsa65PublicKeyDer) {
      if (!mlDsa65SigB64) return false;
      const pqPub = NodeCrypto.createPublicKey({
        key: Buffer.from(user.mlDsa65PublicKeyDer, "base64"),
        format: "der",
        type: "spki",
      });
      const pqOk = NodeCrypto.verify(null, payload, pqPub, Buffer.from(mlDsa65SigB64, "base64"));
      if (!pqOk) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function startCollabServer(
  options: CollabServerOptions,
): Promise<RunningCollabServer> {
  const store = new CollabSqliteStore(options.dbPath);
  const ota = new CollabOtaManager({
    ...options.ota,
    ...(options.onLog && !options.ota?.onLog ? { onLog: options.onLog } : {}),
  });
  const bootstrap = store.ensureBootstrapToken(
    options.bootstrapToken,
    options.forceRotateBootstrapIfNoUsers ? { forceRotateIfNoUsers: true } : undefined,
  );
  const host = options.host ?? "127.0.0.1";
  const socketsByUser = new Map<string, Set<WebSocket>>();

  const notifyThreadMembers = (threadId: string, event: Record<string, unknown>) => {
    const memberIds = store.listThreadMemberIds(threadId);
    const frame = JSON.stringify({ ...event, threadId, timestamp: new Date().toISOString() });
    for (const uid of memberIds) {
      const set = socketsByUser.get(uid);
      if (!set) continue;
      for (const ws of set) {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.send(frame);
          } catch {
            // ignore broken socket
          }
        }
      }
    }
  };

  const server = NodeHttp.createServer(async (req, res) => {
    const reqMethod = req.method ?? "GET";
    const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (options.onLog) {
      const logFn = options.onLog;
      res.once("finish", () => {
        if (reqPath !== "/health") {
          logFn(`${reqMethod} ${reqPath} -> ${res.statusCode}`);
        }
      });
    }
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/health") {
        const build = ota.getBuildInfo();
        sendJson(res, 200, {
          ok: true,
          service: "harpia-collab-server",
          protocol: "pqc-e2e-v1",
          version: build.version,
          sha: build.shortSha,
          hasUsers: store.listUsers().length > 0,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/auth/bootstrap") {
        const body = await readJsonBody(req);
        const bootstrapToken = String(body.bootstrapToken ?? "");
        if (!store.verifyBootstrapToken(bootstrapToken)) {
          sendJson(res, 403, { error: "Invalid or already consumed bootstrap token." });
          return;
        }
        const displayName = String(body.displayName ?? "").trim();
        const keyId = String(body.keyId ?? "").trim();
        const ed25519PublicKeyDer = String(body.ed25519PublicKeyDer ?? "");
        const mlDsa65PublicKeyDer =
          typeof body.mlDsa65PublicKeyDer === "string" ? body.mlDsa65PublicKeyDer : null;
        const x25519PublicKeyDer = String(body.x25519PublicKeyDer ?? "");
        const mlKem768PublicKeyDer = String(body.mlKem768PublicKeyDer ?? "");
        if (
          !displayName ||
          !keyId ||
          !ed25519PublicKeyDer ||
          !x25519PublicKeyDer ||
          !mlKem768PublicKeyDer
        ) {
          sendJson(res, 400, { error: "Missing displayName or PQC public keys." });
          return;
        }
        const user = store.createUser({
          displayName,
          role: "admin",
          keyId,
          ed25519PublicKeyDer,
          mlDsa65PublicKeyDer,
          x25519PublicKeyDer,
          mlKem768PublicKeyDer,
        });
        const sessionToken = store.createSession(user.userId);
        sendJson(res, 201, { user, sessionToken });
        return;
      }

      if (method === "POST" && pathname === "/v1/auth/register") {
        const body = await readJsonBody(req);
        const inviteToken = String(body.inviteToken ?? "").trim();
        if (!store.isInviteValid(inviteToken)) {
          sendJson(res, 403, { error: "Invite token is invalid, expired, or already used." });
          return;
        }
        const displayName = String(body.displayName ?? "").trim();
        const keyId = String(body.keyId ?? "").trim();
        const ed25519PublicKeyDer = String(body.ed25519PublicKeyDer ?? "");
        const mlDsa65PublicKeyDer =
          typeof body.mlDsa65PublicKeyDer === "string" ? body.mlDsa65PublicKeyDer : null;
        const x25519PublicKeyDer = String(body.x25519PublicKeyDer ?? "");
        const mlKem768PublicKeyDer = String(body.mlKem768PublicKeyDer ?? "");
        if (
          !displayName ||
          !keyId ||
          !ed25519PublicKeyDer ||
          !x25519PublicKeyDer ||
          !mlKem768PublicKeyDer
        ) {
          sendJson(res, 400, { error: "Missing displayName or PQC public keys." });
          return;
        }
        store.db.exec("BEGIN");
        let user: CollabUserRecord;
        let sessionToken: string;
        try {
          user = store.createUser({
            displayName,
            role: "member",
            keyId,
            ed25519PublicKeyDer,
            mlDsa65PublicKeyDer,
            x25519PublicKeyDer,
            mlKem768PublicKeyDer,
          });
          if (!store.consumeInvite(inviteToken, user.userId)) {
            store.db.exec("ROLLBACK");
            sendJson(res, 403, { error: "Invalid, expired, or already used invite token." });
            return;
          }
          sessionToken = store.createSession(user.userId);
          store.db.exec("COMMIT");
        } catch (cause) {
          store.db.exec("ROLLBACK");
          throw cause;
        }
        sendJson(res, 201, { user, sessionToken });
        return;
      }

      if (method === "POST" && pathname === "/v1/auth/challenge") {
        const body = await readJsonBody(req);
        const userId = String(body.userId ?? "");
        const user = store.getUser(userId);
        if (!user || user.revokedAt !== null) {
          sendJson(res, 404, { error: "User not found or revoked." });
          return;
        }
        const challenge = store.createChallenge(user.userId);
        sendJson(res, 200, challenge);
        return;
      }

      if (method === "POST" && pathname === "/v1/auth/verify") {
        const body = await readJsonBody(req);
        const challengeId = String(body.challengeId ?? "");
        const ed25519Sig = String(body.ed25519Sig ?? "");
        const mlDsa65Sig = typeof body.mlDsa65Sig === "string" ? body.mlDsa65Sig : undefined;
        const challenge = store.takeChallenge(challengeId);
        if (!challenge) {
          sendJson(res, 401, { error: "Challenge expired or invalid." });
          return;
        }
        const user = store.getUser(challenge.userId);
        if (!user || user.revokedAt !== null) {
          sendJson(res, 403, { error: "User revoked." });
          return;
        }
        if (!verifyHybridChallengeSignature(user, challenge.nonce, ed25519Sig, mlDsa65Sig)) {
          sendJson(res, 401, { error: "Invalid hybrid signature." });
          return;
        }
        const sessionToken = store.createSession(user.userId);
        sendJson(res, 200, { user, sessionToken });
        return;
      }

      const bearer = readBearer(req);
      const caller = bearer ? store.authenticateSession(bearer) : null;
      if (!caller) {
        sendJson(res, 401, { error: "Unauthorized." });
        return;
      }

      if (method === "GET" && pathname === "/v1/me") {
        sendJson(res, 200, { user: caller });
        return;
      }

      if (method === "GET" && pathname === "/v1/members") {
        sendJson(res, 200, { members: store.listUsers().filter((u) => u.revokedAt === null) });
        return;
      }

      if (pathname.startsWith("/v1/admin/")) {
        if (caller.role !== "admin") {
          sendJson(res, 403, { error: "Admin role required." });
          return;
        }
        if (method === "GET" && pathname === "/v1/admin/invites") {
          sendJson(res, 200, { invites: store.listInvites() });
          return;
        }
        if (method === "POST" && pathname === "/v1/admin/invites") {
          const body = await readJsonBody(req);
          const label = String(body.label ?? "Teammate");
          const ttlHours = typeof body.ttlHours === "number" ? body.ttlHours : 72;
          const created = store.createInvite(caller.userId, label, ttlHours);
          sendJson(res, 201, created);
          return;
        }
        const revokeInviteMatch = /^\/v1\/admin\/invites\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && revokeInviteMatch?.[1]) {
          const ok = store.revokeInvite(decodeURIComponent(revokeInviteMatch[1]));
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
        if (method === "GET" && pathname === "/v1/admin/ota") {
          sendJson(res, 200, { ota: ota.getStatus() });
          return;
        }
        if (method === "POST" && pathname === "/v1/admin/ota/check") {
          const status = await ota.checkForUpdate();
          sendJson(res, 200, { ota: status });
          return;
        }
        if (method === "POST" && pathname === "/v1/admin/ota/update") {
          const body = await readJsonBody(req);
          try {
            const status = await ota.applyLatestUpdate({ force: body.force === true });
            sendJson(res, status.state === "restarting" ? 202 : 200, { ota: status });
          } catch (error) {
            sendJson(res, 400, {
              error: error instanceof Error ? error.message : String(error),
              ota: ota.getStatus(),
            });
          }
          return;
        }
        const revokeMemberMatch = /^\/v1\/admin\/members\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && revokeMemberMatch?.[1]) {
          const targetUserId = decodeURIComponent(revokeMemberMatch[1]);
          const ok = store.revokeUser(targetUserId);
          if (ok) {
            const openSockets = socketsByUser.get(targetUserId);
            if (openSockets) {
              for (const ws of openSockets) {
                try {
                  ws.close(4003, "Revoked");
                } catch {
                  ws.terminate();
                }
              }
              socketsByUser.delete(targetUserId);
            }
          }
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
      }

      if (method === "GET" && pathname === "/v1/threads") {
        sendJson(res, 200, { threads: store.listThreadsForUser(caller.userId) });
        return;
      }

      if (method === "POST" && pathname === "/v1/threads") {
        const body = await readJsonBody(req);
        const encryptedMetaJson = String(body.encryptedMetaJson ?? "");
        const envelopes = Array.isArray(body.memberKeyEnvelopes)
          ? (body.memberKeyEnvelopes as Array<{
              readonly userId: string;
              readonly keyEnvelopeJson: string;
            }>)
          : [];
        if (
          !encryptedMetaJson ||
          envelopes.length === 0 ||
          envelopes.some(
            (e) =>
              typeof e?.userId !== "string" ||
              !e.userId.trim() ||
              typeof e?.keyEnvelopeJson !== "string" ||
              !e.keyEnvelopeJson.trim(),
          ) ||
          !envelopes.some((e) => e.userId === caller.userId)
        ) {
          sendJson(res, 400, {
            error:
              "encryptedMetaJson and valid memberKeyEnvelopes (including caller) are required.",
          });
          return;
        }
        const threadId = store.createThread({
          createdBy: caller.userId,
          encryptedMetaJson,
          memberKeyEnvelopes: envelopes,
        });
        notifyThreadMembers(threadId, { type: "thread.created", actorId: caller.userId });
        sendJson(res, 201, { threadId });
        return;
      }

      const threadMatch = /^\/v1\/threads\/([^/]+)(?:\/(.+))?$/.exec(pathname);
      if (threadMatch?.[1]) {
        const threadId = decodeURIComponent(threadMatch[1]);
        const sub = threadMatch[2] ?? "";
        if (!store.isThreadMember(threadId, caller.userId)) {
          sendJson(res, 403, { error: "Not a member of this collab thread." });
          return;
        }

        if (method === "GET" && sub === "") {
          const detail = store.getThreadDetail(threadId, caller.userId);
          sendJson(res, detail ? 200 : 404, detail ?? { error: "Thread not found." });
          return;
        }

        if (method === "POST" && sub === "members") {
          const body = await readJsonBody(req);
          const userId = String(body.userId ?? "");
          const keyEnvelopeJson = String(body.keyEnvelopeJson ?? "");
          if (!userId || !keyEnvelopeJson) {
            sendJson(res, 400, { error: "userId and keyEnvelopeJson are required." });
            return;
          }
          const added = store.addThreadMember(threadId, userId, keyEnvelopeJson);
          if (!added) {
            sendJson(res, 409, {
              error: "User is revoked, not found, or already a thread member.",
            });
            return;
          }
          notifyThreadMembers(threadId, {
            type: "thread.member_added",
            userId,
            actorId: caller.userId,
          });
          sendJson(res, 201, { ok: true });
          return;
        }

        if (method === "POST" && sub === "revisions") {
          const body = await readJsonBody(req);
          const domain = body.domain === "db" ? "db" : "ui";
          const encryptedPayloadJson = String(body.encryptedPayloadJson ?? "");
          if (!encryptedPayloadJson) {
            sendJson(res, 400, { error: "encryptedPayloadJson is required." });
            return;
          }
          const revision = store.addRevision({
            threadId,
            domain,
            authorId: caller.userId,
            encryptedPayloadJson,
          });
          notifyThreadMembers(threadId, {
            type: "revision.published",
            revisionId: revision.revisionId,
            actorId: caller.userId,
          });
          sendJson(res, 201, { revision });
          return;
        }

        if (method === "POST" && sub === "messages") {
          const body = await readJsonBody(req);
          const encryptedBodyJson = String(body.encryptedBodyJson ?? "");
          if (!encryptedBodyJson) {
            sendJson(res, 400, { error: "encryptedBodyJson is required." });
            return;
          }
          const message = store.addMessage({
            threadId,
            authorId: caller.userId,
            encryptedBodyJson,
          });
          notifyThreadMembers(threadId, {
            type: "message.created",
            messageId: message.messageId,
            actorId: caller.userId,
          });
          sendJson(res, 201, { message });
          return;
        }

        if (method === "POST" && sub === "pins") {
          const body = await readJsonBody(req);
          const revisionId = String(body.revisionId ?? "");
          const encryptedPinJson = String(body.encryptedPinJson ?? "");
          if (!revisionId || !encryptedPinJson) {
            sendJson(res, 400, { error: "revisionId and encryptedPinJson are required." });
            return;
          }
          const pin = store.addPin({
            threadId,
            revisionId,
            authorId: caller.userId,
            encryptedPinJson,
          });
          if (!pin) {
            sendJson(res, 404, { error: "Revision not found in this thread." });
            return;
          }
          notifyThreadMembers(threadId, {
            type: "pin.created",
            pinId: pin.pinId,
            actorId: caller.userId,
          });
          sendJson(res, 201, { pin });
          return;
        }

        const pinReplyMatch = /^pins\/([^/]+)\/replies$/.exec(sub);
        if (method === "POST" && pinReplyMatch?.[1]) {
          const pinId = decodeURIComponent(pinReplyMatch[1]);
          const body = await readJsonBody(req);
          const encryptedBodyJson = String(body.encryptedBodyJson ?? "");
          if (!encryptedBodyJson) {
            sendJson(res, 400, { error: "encryptedBodyJson is required." });
            return;
          }
          const reply = store.addPinReply({
            threadId,
            pinId,
            authorId: caller.userId,
            encryptedBodyJson,
          });
          if (!reply) {
            sendJson(res, 404, { error: "Pin not found in this thread." });
            return;
          }
          notifyThreadMembers(threadId, {
            type: "pin.replied",
            pinId,
            replyId: reply.replyId,
            actorId: caller.userId,
          });
          sendJson(res, 201, { reply });
          return;
        }

        const pinPatchMatch = /^pins\/([^/]+)$/.exec(sub);
        if (method === "PATCH" && pinPatchMatch?.[1]) {
          const pinId = decodeURIComponent(pinPatchMatch[1]);
          const body = await readJsonBody(req);
          const status = body.status === "resolved" ? "resolved" : "open";
          const ok = store.setPinStatus(threadId, pinId, status);
          if (ok) {
            notifyThreadMembers(threadId, {
              type: "pin.updated",
              pinId,
              status,
              actorId: caller.userId,
            });
          }
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        if (method === "POST" && sub === "verdicts") {
          const body = await readJsonBody(req);
          const revisionId = String(body.revisionId ?? "");
          const encryptedVerdictJson = String(body.encryptedVerdictJson ?? "");
          if (!revisionId || !encryptedVerdictJson) {
            sendJson(res, 400, { error: "revisionId and encryptedVerdictJson are required." });
            return;
          }
          const verdict = store.upsertVerdict({
            threadId,
            revisionId,
            authorId: caller.userId,
            encryptedVerdictJson,
          });
          if (!verdict) {
            sendJson(res, 404, { error: "Revision not found in this thread." });
            return;
          }
          notifyThreadMembers(threadId, {
            type: "verdict.updated",
            revisionId,
            verdictId: verdict.verdictId,
            actorId: caller.userId,
          });
          sendJson(res, 201, { verdict });
          return;
        }
      }

      sendJson(res, 404, { error: "Not found." });
    } catch (cause) {
      sendJson(res, 400, {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    try {
      const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (parsedUrl.pathname !== "/v1/ws") {
        socket.destroy();
        return;
      }
      const token = parsedUrl.searchParams.get("token") ?? readBearer(req);
      const caller = token ? store.authenticateSession(token) : null;
      if (!caller) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        let set = socketsByUser.get(caller.userId);
        if (!set) {
          set = new Set();
          socketsByUser.set(caller.userId, set);
        }
        set.add(ws);
        ws.on("error", () => {
          ws.terminate();
        });
        ws.on("close", () => {
          set?.delete(ws);
          if (set?.size === 0) socketsByUser.delete(caller.userId);
        });
      });
    } catch {
      socket.destroy();
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      server.once("error", onError);
      server.listen(options.port ?? 4773, host, () => {
        server.off("error", onError);
        resolve();
      });
    });
  } catch (err) {
    wss.close();
    store.close();
    throw err;
  }

  ota.start();

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : (options.port ?? 4773);
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

  return {
    url: `http://${urlHost}:${actualPort}`,
    port: actualPort,
    bootstrapToken: bootstrap.token,
    store,
    ota,
    close: async () => {
      ota.stop();
      for (const set of socketsByUser.values()) {
        for (const ws of set) ws.close();
      }
      socketsByUser.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
