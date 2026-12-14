import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { KeyringService } from "./KeyringService.ts";
import { SealedAuditService, verifySealedAuditBundle } from "./SealedAuditService.ts";

function makeTestLayer(maxEntries = 5000) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-sealed-audit-" });
    const configLayer = ServerConfig.ServerConfig.layerTest(tempDir, tempDir);
    const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
    const keyringLayer = KeyringService.layer.pipe(Layer.provide(secretStoreLayer));
    const auditLayer = Layer.effect(
      SealedAuditService,
      SealedAuditService.makeWithMaxEntries(maxEntries),
    ).pipe(Layer.provide(Layer.mergeAll(secretStoreLayer, keyringLayer)));
    return Layer.mergeAll(configLayer, secretStoreLayer, keyringLayer, auditLayer).pipe(
      Layer.provideMerge(NodeCrypto.layer),
    );
  });
}

describe("SealedAuditService (PQC Signed Audit Log)", () => {
  it.effect("appends PQC-signed entries, verifies online and offline, and detects tampering", () =>
    Effect.gen(function* () {
      const layer = yield* makeTestLayer();
      yield* Effect.gen(function* () {
        const audit = yield* SealedAuditService;
        const secretStore = yield* ServerSecretStore.ServerSecretStore;

        const e1 = yield* audit.append({
          domain: "vault",
          actor: "user",
          action: "secret.upsert",
          targetType: "secret",
          targetName: "OPENAI_API_KEY",
          outcome: "allowed",
        });
        const e2 = yield* audit.append({
          domain: "policy",
          actor: "agent",
          action: "policy.evaluate",
          targetType: "git_mutation",
          targetName: "git push --force",
          outcome: "denied",
          detail: "Blocked by Peer Guard",
        });

        expect(e1.seq).toBe(1);
        expect(e2.seq).toBe(2);
        expect(e2.prevHash).toBe(e1.entryHash);
        expect(e1.signingAlg).toBe("ed25519+ml-dsa-65");
        expect(e1.signature.mlDsa65).toBeTruthy();

        const verification = yield* audit.verify();
        expect(verification.valid).toBe(true);
        expect(verification.verifiedEntries).toBe(2);
        expect(verification.pqcSigned).toBe(true);

        const bundle = yield* audit.exportBundle();
        expect(verifySealedAuditBundle(bundle)).toEqual({ valid: true, verifiedEntries: 2 });

        // Tamper with the stored JSON on disk (modify detail without re-signing)
        const raw = yield* secretStore.get("harpia-sealed-audit-v1");
        if (raw._tag === "None") throw new Error("Expected audit file");
        const tampered = Buffer.from(raw.value)
          .toString("utf8")
          .replace("Blocked by Peer Guard", "Allowed by attacker");
        yield* secretStore.set("harpia-sealed-audit-v1", Buffer.from(tampered, "utf8"));

        const tamperedCheck = yield* audit.verify();
        expect(tamperedCheck.valid).toBe(false);
        expect(tamperedCheck.failureReason).toBeTruthy();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("creates a signed checkpoint on rollover and remains valid across key rotation", () =>
    Effect.gen(function* () {
      const layer = yield* makeTestLayer(3);
      yield* Effect.gen(function* () {
        const audit = yield* SealedAuditService;
        const keyring = yield* KeyringService;

        for (let i = 1; i <= 2; i++) {
          yield* audit.append({
            domain: "vault",
            actor: "user",
            action: "secret.upsert",
            targetType: "secret",
            targetName: `KEY_${i}`,
            outcome: "allowed",
          });
        }

        const rotated = yield* keyring.rotateKey();
        expect(rotated.newKeyId).not.toBe(rotated.previousKeyId);

        for (let i = 3; i <= 5; i++) {
          yield* audit.append({
            domain: "auth",
            actor: "mcp",
            action: "rpc.denied",
            targetType: "rpc",
            targetName: `method_${i}`,
            outcome: "denied",
          });
        }

        const verification = yield* audit.verify();
        expect(verification.valid).toBe(true);
        expect(verification.hasCheckpoint).toBe(true);
        expect(verification.totalEntries).toBe(3);
        expect(verification.verifiedEntries).toBe(3);

        const bundle = yield* audit.exportBundle();
        expect(bundle.checkpoint).not.toBeNull();
        expect(bundle.checkpoint?.firstSeq).toBe(3);
        expect(bundle.publicKeys.length).toBe(2);
        expect(verifySealedAuditBundle(bundle)).toEqual({ valid: true, verifiedEntries: 3 });

        // Truncating all entries after a checkpoint must fail offline verification
        expect(verifySealedAuditBundle({ ...bundle, entries: [] }).valid).toBe(false);

        // Altering prevHash on an entry must fail offline verification
        const splicedEntries = bundle.entries.map((entry, idx) =>
          idx === 1 ? { ...entry, prevHash: "f".repeat(64) } : entry,
        );
        expect(verifySealedAuditBundle({ ...bundle, entries: splicedEntries }).valid).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
