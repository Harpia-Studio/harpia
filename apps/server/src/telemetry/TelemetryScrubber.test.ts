// oxlint-disable effecttsgo/node-builtin-import -- Tests create temporary vault directories for VaultService integration checks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { VaultSecretName } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as VaultService from "../vault/VaultService.ts";
import { scrubTelemetryText, TelemetryScrubber, truncateUtf8Bytes } from "./TelemetryScrubber.ts";

const withTempBaseDir = <A, E, R>(
  fn: (baseDir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-telemetry-scrub-")),
    ),
    fn,
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );

const makeVaultAndScrubberLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(baseDir, baseDir);
  const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
  const vaultLayer = VaultService.layer.pipe(
    Layer.provideMerge(secretStoreLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
  return TelemetryScrubber.layer.pipe(Layer.provideMerge(vaultLayer));
};

describe("TelemetryScrubber", () => {
  it("redacts raw, URL-encoded, base64, and JSON-escaped vault secrets", () => {
    const secretValue = 's3cr3t/val+with"quote\\and\nline';
    const urlEncoded = encodeURIComponent(secretValue);
    const base64Encoded = Buffer.from(secretValue, "utf8").toString("base64");
    const jsonEscaped = secretValue
      .replaceAll("\\", "\\\\")
      .replaceAll('"', '\\"')
      .replaceAll("\n", "\\n");

    const payload = [
      `raw=${secretValue}`,
      `url=${urlEncoded}`,
      `b64=${base64Encoded}`,
      `json="${jsonEscaped}"`,
    ].join(" | ");

    const result = scrubTelemetryText(payload, [{ name: "APP_SECRET", value: secretValue }]);

    assert.isFalse(result.text.includes(secretValue));
    assert.isFalse(result.text.includes(urlEncoded));
    assert.isFalse(result.text.includes(base64Encoded));
    assert.isFalse(result.text.includes(jsonEscaped));
    assert.strictEqual(
      result.text,
      'raw=[REDACTED:APP_SECRET] | url=[REDACTED:APP_SECRET] | b64=[REDACTED:APP_SECRET] | json="[REDACTED:APP_SECRET]"',
    );
    assert.strictEqual(result.redactedCount, 4);
    assert.isFalse(result.truncated);
  });

  it("redacts JWTs, bearer tokens, known token prefixes, credential URLs, and high-entropy secrets", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const bearerToken = "opaqueBearerTok987654321";
    const apiToken = "sk_live_99887766554433221100";
    const credUrl = "postgres://admin:topSecretPass@db.internal:5432/harpia";
    const randomKey = "aB9kLm2nPq7rSt4vWx8yZa3cDe6fGh1jKl5mNp0q";
    const safeUuid = "9c0079e3-52d0-46ff-b3f0-05b3758164f7";

    const input = [
      `jwt=${jwt}`,
      `Authorization: Bearer ${bearerToken}`,
      `stripe=${apiToken}`,
      `db="${credUrl}"`,
      `key=${randomKey}`,
      `threadId=${safeUuid}`,
    ].join("\n");

    const result = scrubTelemetryText(input);

    assert.isFalse(result.text.includes(jwt));
    assert.isFalse(result.text.includes(bearerToken));
    assert.isFalse(result.text.includes(apiToken));
    assert.isFalse(result.text.includes("topSecretPass"));
    assert.isFalse(result.text.includes(randomKey));
    assert.isTrue(result.text.includes("[REDACTED:jwt]"));
    assert.isTrue(result.text.includes("Authorization: Bearer [REDACTED:bearer]"));
    assert.isTrue(result.text.includes("[REDACTED:token]"));
    assert.isTrue(result.text.includes('db="[REDACTED:credential_url]"'));
    assert.isTrue(result.text.includes("[REDACTED:high_entropy]"));
    assert.isTrue(result.text.includes(`threadId=${safeUuid}`));
    assert.strictEqual(result.redactedCount, 5);
  });

  it("truncates UTF-8 text safely without splitting multi-byte characters or surrogate pairs", () => {
    const sample = "ok-é-中-🚀-tail";
    // "ok-" = 3B, "é" = 2B (5), "-" = 1B (6), "中" = 3B (9), "-" = 1B (10), "🚀" = 4B (14)
    const cutBeforeEmoji = truncateUtf8Bytes(sample, 12);
    assert.strictEqual(cutBeforeEmoji.text, "ok-é-中-");
    assert.isTrue(cutBeforeEmoji.truncated);
    assert.strictEqual(cutBeforeEmoji.finalBytes, 10);
    assert.strictEqual(cutBeforeEmoji.originalBytes, Buffer.byteLength(sample, "utf8"));
    assert.isAtMost(Buffer.byteLength(cutBeforeEmoji.text, "utf8"), 12);

    const cutIncludingEmoji = truncateUtf8Bytes(sample, 14);
    assert.strictEqual(cutIncludingEmoji.text, "ok-é-中-🚀");
    assert.isTrue(cutIncludingEmoji.truncated);
    assert.strictEqual(cutIncludingEmoji.finalBytes, 14);

    const noCut = truncateUtf8Bytes(sample, 64);
    assert.strictEqual(noCut.text, sample);
    assert.isFalse(noCut.truncated);
    assert.strictEqual(noCut.finalBytes, noCut.originalBytes);

    const scrubbedAndTruncated = scrubTelemetryText("hello sk_live_1234567890abcd 🚀", [], {
      maxBytes: 22,
    });
    assert.isTrue(scrubbedAndTruncated.truncated);
    assert.isAtMost(Buffer.byteLength(scrubbedAndTruncated.text, "utf8"), 22);
    assert.isFalse(scrubbedAndTruncated.text.includes("sk_live_1234567890abcd"));
  });

  it.effect(
    "invalidates VaultService scrub cache on mutation so read/export re-scrubbing catches secrets added later",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;
          const scrubber = yield* TelemetryScrubber;

          const initialTargets = yield* vault.getScrubTargets();
          assert.strictEqual(initialTargets.length, 0);

          // Step 1: record a tool output before the secret exists in the vault.
          const laterSecretValue = "late-added-vault-secret-value-42";
          const persisted = yield* scrubber.scrubForWrite(
            `tool output leaked ${laterSecretValue} and ok text`,
          );
          assert.isTrue(persisted.text.includes(laterSecretValue));

          // Cached targets should still be empty until mutation.
          const cachedAgain = yield* vault.getScrubTargets();
          assert.strictEqual(cachedAgain.length, 0);

          // Step 2: add the secret to VaultService (must invalidate cache).
          const created = yield* vault.upsertSecret({
            name: VaultSecretName.make("LATE_SECRET"),
            value: laterSecretValue,
            scope: "global",
            kind: "env",
            approvalMode: "auto",
          });

          const refreshedTargets = yield* vault.getScrubTargets();
          assert.strictEqual(refreshedTargets.length, 1);
          assert.strictEqual(refreshedTargets[0]?.name, "LATE_SECRET");

          // VaultService.scrubText also uses the refreshed cache.
          const directScrub = yield* vault.scrubText(`direct=${laterSecretValue}`);
          assert.strictEqual(directScrub.text, "direct=[REDACTED:LATE_SECRET]");
          assert.strictEqual(directScrub.redactedCount, 1);

          // Step 3: read/export-time re-scrubbing redacts the previously persisted output.
          const onRead = yield* scrubber.scrubForRead(persisted.text);
          assert.isFalse(onRead.text.includes(laterSecretValue));
          assert.strictEqual(onRead.text, "tool output leaked [REDACTED:LATE_SECRET] and ok text");
          assert.strictEqual(onRead.redactedCount, 1);

          // Step 4: updating or rotating key keeps cache valid; deleting invalidates cache.
          const updatedSecretValue = "rotated-vault-secret-value-99";
          yield* vault.upsertSecret({
            name: VaultSecretName.make("LATE_SECRET"),
            value: updatedSecretValue,
            scope: "global",
            kind: "env",
            approvalMode: "auto",
          });
          const afterUpdate = yield* scrubber.scrubForRead(`val=${updatedSecretValue}`);
          assert.strictEqual(afterUpdate.text, "val=[REDACTED:LATE_SECRET]");

          yield* vault.rotateKey();
          const afterRotate = yield* scrubber.scrubForRead(`val=${updatedSecretValue}`);
          assert.strictEqual(afterRotate.text, "val=[REDACTED:LATE_SECRET]");

          yield* vault.deleteSecret({ id: created.id });
          const targetsAfterDelete = yield* vault.getScrubTargets();
          assert.strictEqual(targetsAfterDelete.length, 0);
        }).pipe(Effect.provide(makeVaultAndScrubberLayer(baseDir))),
      ),
  );

  it.effect("supports layerNoop and scrubOptional for null/undefined inputs", () =>
    Effect.gen(function* () {
      const scrubber = yield* TelemetryScrubber;
      const nullRes = yield* scrubber.scrubOptional(null);
      const undefRes = yield* scrubber.scrubOptional(undefined);
      const valRes = yield* scrubber.scrubOptional("Authorization: Bearer secretToken12345");
      assert.isNull(nullRes);
      assert.isNull(undefRes);
      assert.strictEqual(valRes?.text, "Authorization: Bearer [REDACTED:bearer]");
    }).pipe(Effect.provide(TelemetryScrubber.layerNoop)),
  );
});
