/* oxlint-disable effecttsgo/global-fetch, effecttsgo/node-builtin-import -- Integration test exercising standalone HTTP server with Node fetch and crypto. */
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import {
  decryptHybridV2,
  decryptRoomBlob,
  encryptHybridV2ForRecipient,
  encryptRoomBlob,
  generateHybridKeyBundle,
  generateRoomKeyB64,
  type SerializedHybridKeyBundle,
} from "../../server/src/security/HarpiaCrypto.ts";
import { startCollabServer } from "./server.ts";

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
  if (!bundle.mlDsa65PrivateKeyDer) return { ed25519Sig };
  const pqcPriv = NodeCrypto.createPrivateKey({
    key: Buffer.from(bundle.mlDsa65PrivateKeyDer, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const mlDsa65Sig = NodeCrypto.sign(null, payload, pqcPriv).toString("base64");
  return { ed25519Sig, mlDsa65Sig };
}

describe("Harpia Collab Server (Zero-Knowledge PQC Relay)", () => {
  it("runs full E2E PQC flow: bootstrap admin, invite teammate, wrap room key, encrypt revisions/pins/verdicts, and prove zero plaintext in SQLite", async () => {
    const running = await startCollabServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      bootstrapToken: "test-bootstrap-secret-123",
    });

    try {
      const fixedIso = "2026-12-14T12:00:00.000Z";
      const joaoKeys = generateHybridKeyBundle(fixedIso);
      const kermitKeys = generateHybridKeyBundle(fixedIso);

      // 1. Bootstrap Joao as Admin
      const bootRes = await fetch(`${running.url}/v1/auth/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bootstrapToken: "test-bootstrap-secret-123",
          displayName: "Joao",
          keyId: joaoKeys.keyId,
          ed25519PublicKeyDer: joaoKeys.ed25519PublicKeyDer,
          mlDsa65PublicKeyDer: joaoKeys.mlDsa65PublicKeyDer ?? null,
          x25519PublicKeyDer: joaoKeys.x25519PublicKeyDer,
          mlKem768PublicKeyDer: joaoKeys.mlKem768PublicKeyDer!,
        }),
      });
      expect(bootRes.status).toBe(201);
      const bootData = (await bootRes.json()) as {
        user: { userId: string; role: string };
        sessionToken: string;
      };
      expect(bootData.user.role).toBe("admin");

      // 2. Admin creates one-time invite for Kermit
      const invRes = await fetch(`${running.url}/v1/admin/invites`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bootData.sessionToken}`,
        },
        body: JSON.stringify({ label: "Kermit" }),
      });
      expect(invRes.status).toBe(201);
      const invData = (await invRes.json()) as { token: string };
      expect(invData.token.startsWith("hci_")).toBe(true);

      // 3. Kermit registers with the one-time invite
      const regRes = await fetch(`${running.url}/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: invData.token,
          displayName: "Kermit",
          keyId: kermitKeys.keyId,
          ed25519PublicKeyDer: kermitKeys.ed25519PublicKeyDer,
          mlDsa65PublicKeyDer: kermitKeys.mlDsa65PublicKeyDer ?? null,
          x25519PublicKeyDer: kermitKeys.x25519PublicKeyDer,
          mlKem768PublicKeyDer: kermitKeys.mlKem768PublicKeyDer!,
        }),
      });
      expect(regRes.status).toBe(201);
      const regData = (await regRes.json()) as {
        user: { userId: string; role: string };
        sessionToken: string;
      };
      expect(regData.user.role).toBe("member");

      // Reuse of one-time invite must fail
      const reuseRes = await fetch(`${running.url}/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: invData.token,
          displayName: "Attacker",
          keyId: "k",
          ed25519PublicKeyDer: "e",
          x25519PublicKeyDer: "x",
          mlKem768PublicKeyDer: "m",
        }),
      });
      expect(reuseRes.status).toBe(403);

      // 4. Joao creates encrypted Collab Thread and wraps room key for both Joao and Kermit via X25519 + ML-KEM-768
      const roomKeyB64 = generateRoomKeyB64();
      const encryptedMeta = encryptRoomBlob(
        roomKeyB64,
        JSON.stringify({ title: "Frontdesk Home Redesign", description: "Header variations" }),
        "collab:thread:meta",
      );
      const joaoEnv = encryptHybridV2ForRecipient(
        {
          keyId: joaoKeys.keyId,
          x25519PublicKeyDer: joaoKeys.x25519PublicKeyDer,
          mlKem768PublicKeyDer: joaoKeys.mlKem768PublicKeyDer!,
        },
        roomKeyB64,
        "collab:room-key",
      );
      const kermitEnv = encryptHybridV2ForRecipient(
        {
          keyId: kermitKeys.keyId,
          x25519PublicKeyDer: kermitKeys.x25519PublicKeyDer,
          mlKem768PublicKeyDer: kermitKeys.mlKem768PublicKeyDer!,
        },
        roomKeyB64,
        "collab:room-key",
      );

      const createThreadRes = await fetch(`${running.url}/v1/threads`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bootData.sessionToken}`,
        },
        body: JSON.stringify({
          encryptedMetaJson: JSON.stringify(encryptedMeta),
          memberKeyEnvelopes: [
            { userId: bootData.user.userId, keyEnvelopeJson: JSON.stringify(joaoEnv) },
            { userId: regData.user.userId, keyEnvelopeJson: JSON.stringify(kermitEnv) },
          ],
        }),
      });
      expect(createThreadRes.status).toBe(201);
      const { threadId } = (await createThreadRes.json()) as { threadId: string };

      // 5. Joao publishes an encrypted UI Studio revision
      const encryptedRevision = encryptRoomBlob(
        roomKeyB64,
        JSON.stringify({ title: "Frontdesk v1", html: "<div>Secret Frontdesk UI</div>" }),
        `collab:revision:${threadId}`,
      );
      const revRes = await fetch(`${running.url}/v1/threads/${threadId}/revisions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bootData.sessionToken}`,
        },
        body: JSON.stringify({
          domain: "ui",
          encryptedPayloadJson: JSON.stringify(encryptedRevision),
        }),
      });
      expect(revRes.status).toBe(201);
      const { revision } = (await revRes.json()) as { revision: { revisionId: string } };

      // 6. Kermit fetches the thread, unwraps the room key with ML-KEM-768 + X25519, and decrypts
      const detailRes = await fetch(`${running.url}/v1/threads/${threadId}`, {
        headers: { authorization: `Bearer ${regData.sessionToken}` },
      });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        thread: { encryptedMetaJson: string; keyEnvelopeJson: string };
        revisions: Array<{ revisionId: string; encryptedPayloadJson: string }>;
      };
      const unwrappedRoomKey = decryptHybridV2(
        kermitKeys,
        JSON.parse(detail.thread.keyEnvelopeJson),
        "collab:room-key",
      );
      expect(unwrappedRoomKey).toBe(roomKeyB64);

      const decryptedMeta = JSON.parse(
        decryptRoomBlob(
          unwrappedRoomKey,
          JSON.parse(detail.thread.encryptedMetaJson),
          "collab:thread:meta",
        ),
      ) as { title: string };
      expect(decryptedMeta.title).toBe("Frontdesk Home Redesign");

      // 7. Kermit creates a spatial pin ticket & verdict
      const pinBlob = encryptRoomBlob(
        unwrappedRoomKey,
        JSON.stringify({
          targetKind: "ui-point",
          xPct: 42,
          yPct: 18,
          comment: "Make the CTA button blue",
        }),
        `collab:pin:${threadId}`,
      );
      const pinRes = await fetch(`${running.url}/v1/threads/${threadId}/pins`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${regData.sessionToken}`,
        },
        body: JSON.stringify({
          revisionId: revision.revisionId,
          encryptedPinJson: JSON.stringify(pinBlob),
        }),
      });
      expect(pinRes.status).toBe(201);

      // 8. ZERO-KNOWLEDGE PROOF: verify SQLite contains ZERO plaintext strings
      const rawThreads = JSON.stringify(running.store.db.prepare("SELECT * FROM threads").all());
      const rawRevs = JSON.stringify(running.store.db.prepare("SELECT * FROM revisions").all());
      const rawPins = JSON.stringify(running.store.db.prepare("SELECT * FROM pins").all());
      expect(rawThreads).not.toContain("Frontdesk Home Redesign");
      expect(rawRevs).not.toContain("Secret Frontdesk UI");
      expect(rawPins).not.toContain("Make the CTA button blue");

      // 9. Admin revokes Kermit -> Kermit immediately loses access
      const revokeRes = await fetch(`${running.url}/v1/admin/members/${regData.user.userId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${bootData.sessionToken}` },
      });
      expect(revokeRes.status).toBe(200);
      const deniedRes = await fetch(`${running.url}/v1/threads`, {
        headers: { authorization: `Bearer ${regData.sessionToken}` },
      });
      expect(deniedRes.status).toBe(401);
    } finally {
      await running.close();
    }
  });

  it("rejects PQC ML-DSA-65 downgrade on /v1/auth/verify and blocks cross-thread pin/revision IDOR", async () => {
    const running = await startCollabServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      bootstrapToken: "sec-regression-bootstrap",
    });

    try {
      const adminKeys = generateHybridKeyBundle("2026-12-14T12:00:00.000Z");
      const bootRes = await fetch(`${running.url}/v1/auth/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bootstrapToken: "sec-regression-bootstrap",
          displayName: "Admin",
          keyId: adminKeys.keyId,
          ed25519PublicKeyDer: adminKeys.ed25519PublicKeyDer,
          mlDsa65PublicKeyDer: adminKeys.mlDsa65PublicKeyDer ?? null,
          x25519PublicKeyDer: adminKeys.x25519PublicKeyDer,
          mlKem768PublicKeyDer: adminKeys.mlKem768PublicKeyDer!,
        }),
      });
      expect(bootRes.status).toBe(201);
      const boot = (await bootRes.json()) as { user: { userId: string }; sessionToken: string };

      // 1. PQC downgrade check: omitting mlDsa65Sig when user has mlDsa65PublicKeyDer MUST fail 401
      const ch1Res = await fetch(`${running.url}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: boot.user.userId }),
      });
      const ch1 = (await ch1Res.json()) as { challengeId: string; nonce: string };
      const sig1 = signAuthChallenge(adminKeys, boot.user.userId, ch1.nonce);
      const downgradeRes = await fetch(`${running.url}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeId: ch1.challengeId,
          ed25519Sig: sig1.ed25519Sig,
        }),
      });
      if (adminKeys.mlDsa65PublicKeyDer) {
        expect(downgradeRes.status).toBe(401);
      }

      // Full hybrid signature MUST succeed
      const ch2Res = await fetch(`${running.url}/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: boot.user.userId }),
      });
      const ch2 = (await ch2Res.json()) as { challengeId: string; nonce: string };
      const sig2 = signAuthChallenge(adminKeys, boot.user.userId, ch2.nonce);
      const okVerify = await fetch(`${running.url}/v1/auth/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeId: ch2.challengeId,
          ed25519Sig: sig2.ed25519Sig,
          ...(sig2.mlDsa65Sig ? { mlDsa65Sig: sig2.mlDsa65Sig } : {}),
        }),
      });
      expect(okVerify.status).toBe(200);

      // 2. Cross-thread IDOR check: create threadA + revisionA + pinA, and threadB
      const makeThread = async () => {
        const key = generateRoomKeyB64();
        const meta = encryptRoomBlob(key, JSON.stringify({ title: "T" }), "collab:thread:meta");
        const env = encryptHybridV2ForRecipient(
          {
            keyId: adminKeys.keyId,
            x25519PublicKeyDer: adminKeys.x25519PublicKeyDer,
            mlKem768PublicKeyDer: adminKeys.mlKem768PublicKeyDer!,
          },
          key,
          "collab:room-key",
        );
        const res = await fetch(`${running.url}/v1/threads`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${boot.sessionToken}`,
          },
          body: JSON.stringify({
            encryptedMetaJson: JSON.stringify(meta),
            memberKeyEnvelopes: [
              { userId: boot.user.userId, keyEnvelopeJson: JSON.stringify(env) },
            ],
          }),
        });
        return ((await res.json()) as { threadId: string }).threadId;
      };

      const threadA = await makeThread();
      const threadB = await makeThread();

      const revA = (await (
        await fetch(`${running.url}/v1/threads/${threadA}/revisions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${boot.sessionToken}`,
          },
          body: JSON.stringify({ domain: "ui", encryptedPayloadJson: "{}" }),
        })
      ).json()) as { revision: { revisionId: string } };

      // Pin on threadB referencing threadA's revisionId MUST fail 404
      const crossPinRes = await fetch(`${running.url}/v1/threads/${threadB}/pins`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${boot.sessionToken}`,
        },
        body: JSON.stringify({ revisionId: revA.revision.revisionId, encryptedPinJson: "{}" }),
      });
      expect(crossPinRes.status).toBe(404);

      // Valid pin on threadA, then reply via threadB MUST fail 404
      const pinA = (await (
        await fetch(`${running.url}/v1/threads/${threadA}/pins`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${boot.sessionToken}`,
          },
          body: JSON.stringify({ revisionId: revA.revision.revisionId, encryptedPinJson: "{}" }),
        })
      ).json()) as { pin: { pinId: string } };

      const crossReplyRes = await fetch(
        `${running.url}/v1/threads/${threadB}/pins/${pinA.pin.pinId}/replies`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${boot.sessionToken}`,
          },
          body: JSON.stringify({ encryptedBodyJson: "{}" }),
        },
      );
      expect(crossReplyRes.status).toBe(404);
    } finally {
      await running.close();
    }
  });
});
