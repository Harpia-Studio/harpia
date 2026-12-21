// oxlint-disable effecttsgo/node-builtin-import -- Tests create temporary vault directories using node:fs/promises, node:os, and node:path.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  VaultOperationError,
  VaultPasskeyRegistrationId,
  VaultProfileSlug,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { BrowserContext, CDPSession, Page, Route } from "playwright-core";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import {
  generateTestFixtureP256Keypair,
  isPublicSuffixRpId,
  layerWithOptions,
  validatePasskeyRpId,
  VaultPasskeyEnrollment,
} from "./VaultPasskeyEnrollment.ts";
import * as VaultService from "./VaultService.ts";

const isVaultOperationError = Schema.is(VaultOperationError);

const withTempBaseDir = <A, E, R>(
  fn: (baseDir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-vault-passkey-test-")),
    ),
    fn,
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );

interface MockCdpCredential {
  readonly credentialId: string;
  readonly isResidentCredential: boolean;
  readonly rpId?: string;
  readonly privateKey: string;
  readonly userHandle?: string;
  readonly signCount: number;
}

interface FakeBrowserScenario {
  readonly onGoto?: (url: string, state: FakeBrowserState) => Promise<void> | void;
  readonly onPoll?: (pollIndex: number, state: FakeBrowserState) => Promise<void> | void;
  readonly evaluateResult?: boolean;
}

interface FakeBrowserState {
  currentUrl: string;
  closed: boolean;
  cdpCommands: Array<string>;
  credentials: Array<MockCdpCredential>;
  authenticatorRemoved: boolean;
  routeHandler: ((route: Route) => Promise<void> | void) | null;
}

function makeFakeBrowserLayer(scenario: FakeBrowserScenario): {
  readonly layer: Layer.Layer<ServerBrowser.HeadlessBrowserContextProvider>;
  readonly states: Array<FakeBrowserState>;
} {
  const states: Array<FakeBrowserState> = [];

  const provider = ServerBrowser.HeadlessBrowserContextProvider.of({
    acquireEphemeralContext: () =>
      Effect.sync(() => {
        const state: FakeBrowserState = {
          currentUrl: "about:blank",
          closed: false,
          cdpCommands: [],
          credentials: [],
          authenticatorRemoved: false,
          routeHandler: null,
        };
        states.push(state);
        let pollCount = 0;

        const cdp = {
          send: async (method: string) => {
            state.cdpCommands.push(method);
            if (method === "WebAuthn.enable") {
              return {};
            }
            if (method === "WebAuthn.addVirtualAuthenticator") {
              return { authenticatorId: "vauth-test-1" };
            }
            if (method === "WebAuthn.removeVirtualAuthenticator") {
              state.authenticatorRemoved = true;
              return {};
            }
            if (method === "WebAuthn.getCredentials") {
              if (pollCount > 0 && scenario.onPoll !== undefined) {
                await scenario.onPoll(pollCount, state);
              }
              pollCount += 1;
              return { credentials: [...state.credentials] };
            }
            return {};
          },
        } as unknown as CDPSession;

        const page = {
          route: async (_pattern: string, handler: (route: Route) => Promise<void> | void) => {
            state.routeHandler = handler;
          },
          goto: async (url: string) => {
            if (state.routeHandler !== null) {
              let aborted = false;
              const fakeRoute = {
                request: () => ({
                  url: () => url,
                  isNavigationRequest: () => true,
                }),
                abort: async () => {
                  aborted = true;
                },
                continue: async () => {},
              } as unknown as Route;
              await state.routeHandler(fakeRoute);
              if (aborted) {
                throw new Error("net::ERR_BLOCKED_BY_CLIENT");
              }
            }
            state.currentUrl = url;
            if (scenario.onGoto !== undefined) {
              await scenario.onGoto(url, state);
            }
          },
          url: () => state.currentUrl,
          evaluate: async () => scenario.evaluateResult ?? false,
        } as unknown as Page;

        const context = {} as unknown as BrowserContext;

        return {
          context,
          page,
          cdp,
          close: async () => {
            state.closed = true;
          },
        } satisfies ServerBrowser.EphemeralHeadlessBrowserLease;
      }),
  });

  return {
    layer: Layer.succeed(ServerBrowser.HeadlessBrowserContextProvider, provider),
    states,
  };
}

function makeTestLayer(
  baseDir: string,
  browserLayer: Layer.Layer<ServerBrowser.HeadlessBrowserContextProvider>,
  options?: { readonly registrationTimeoutMs?: number; readonly pollIntervalMs?: number },
) {
  const configLayer = ServerConfig.layerTest(baseDir, baseDir);
  const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
  const vaultLayer = VaultService.layer.pipe(
    Layer.provideMerge(secretStoreLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
  const enrollmentLayer = layerWithOptions({
    pollIntervalMs: options?.pollIntervalMs ?? 5,
    registrationTimeoutMs: options?.registrationTimeoutMs ?? 5_000,
  }).pipe(Layer.provideMerge(vaultLayer), Layer.provideMerge(browserLayer));

  return enrollmentLayer;
}

describe("VaultPasskeyEnrollment", () => {
  it("validates RP IDs and rejects public suffixes and mismatched hosts", () => {
    assert.isTrue(isPublicSuffixRpId("com"));
    assert.isTrue(isPublicSuffixRpId("co.uk"));
    assert.isTrue(isPublicSuffixRpId("github.io"));
    assert.isTrue(isPublicSuffixRpId("127.0.0.1"));
    assert.isFalse(isPublicSuffixRpId("github.com"));
    assert.isFalse(isPublicSuffixRpId("myorg.awsapps.com"));

    const allowed = ["https://myorg.awsapps.com", "https://github.com"];
    const valid = validatePasskeyRpId(
      "myorg.awsapps.com",
      allowed,
      "https://myorg.awsapps.com/start/#/security",
    );
    assert.isTrue(valid.ok);
    if (valid.ok) {
      assert.strictEqual(valid.rpId, "myorg.awsapps.com");
    }

    const awsPrivateSuffix = validatePasskeyRpId(
      "awsapps.com",
      allowed,
      "https://myorg.awsapps.com/start/#/security",
    );
    assert.isFalse(awsPrivateSuffix.ok);

    const publicSuffix = validatePasskeyRpId(
      "com",
      allowed,
      "https://github.com/settings/passkeys",
    );
    assert.isFalse(publicSuffix.ok);

    const privateSuffix = validatePasskeyRpId(
      "github.io",
      ["https://user.github.io"],
      "https://user.github.io/passkeys",
    );
    assert.isFalse(privateSuffix.ok);

    const mismatched = validatePasskeyRpId(
      "evil.example",
      allowed,
      "https://github.com/settings/passkeys",
    );
    assert.isFalse(mismatched.ok);
  });

  it.effect(
    "completes IdP passkey registration ceremony, persists idp_ceremony passkey, and supports revoke and delete",
    () =>
      withTempBaseDir((baseDir) => {
        const fixture = generateTestFixtureP256Keypair();
        const rawCredIdBytes = Buffer.from(fixture.credentialIdB64Url, "base64url");
        const rawUserHandleBytes = Buffer.from("user-handle-42", "utf8");

        const fakeBrowser = makeFakeBrowserLayer({
          onPoll: (_pollIndex, state) => {
            if (state.credentials.length === 0) {
              state.credentials.push({
                credentialId: rawCredIdBytes.toString("base64"),
                isResidentCredential: true,
                rpId: "github.com",
                privateKey: fixture.privateKeyPkcs8B64,
                userHandle: rawUserHandleBytes.toString("base64"),
                signCount: 1,
              });
            }
          },
        });

        const program = Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;
          const enrollment = yield* VaultPasskeyEnrollment;

          const profile = yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("gh-work"),
            provider: "gh",
            binary: "gh",
            scope: "global",
            sso: {
              authMode: "sso_device_flow",
              allowedAuthOrigins: ["https://github.com"],
              idpAdapter: "github",
              registrationUrl: "https://github.com/settings/passkeys",
            },
          });

          const session = yield* enrollment.startPasskeyRegistration({
            profileId: profile.id,
            registrationUrl: "https://github.com/settings/passkeys",
            label: "GitHub Work Passkey",
          });

          assert.strictEqual(session.status, "completed");
          assert.isDefined(session.passkey);
          assert.strictEqual(session.passkey?.rpId, "github.com");
          assert.strictEqual(session.passkey?.credentialIdB64Url, fixture.credentialIdB64Url);
          assert.strictEqual(
            session.passkey?.userHandleB64Url,
            rawUserHandleBytes.toString("base64url"),
          );
          assert.strictEqual(session.passkey?.enrollmentSource, "idp_ceremony");
          assert.strictEqual(session.passkey?.signCounter, 1);
          assert.strictEqual(session.passkey?.label, "GitHub Work Passkey");

          const tracked = yield* enrollment.getRegistrationSession(session.id);
          assert.strictEqual(tracked?.status, "completed");

          assert.strictEqual(fakeBrowser.states.length, 1);
          assert.isTrue(fakeBrowser.states[0]!.closed);
          assert.isTrue(fakeBrowser.states[0]!.authenticatorRemoved);
          assert.include(fakeBrowser.states[0]!.cdpCommands, "WebAuthn.enable");
          assert.include(fakeBrowser.states[0]!.cdpCommands, "WebAuthn.addVirtualAuthenticator");
          assert.include(fakeBrowser.states[0]!.cdpCommands, "WebAuthn.getCredentials");

          const material = yield* vault.resolveWebAuthMaterialInternal(profile.id);
          assert.strictEqual(material.passkeys.length, 1);
          assert.strictEqual(material.passkeys[0]!.privateKeyPkcs8B64, fixture.privateKeyPkcs8B64);

          const passkeyId = session.passkey!.id;

          // Reverse state 1: soft-revoke removes passkey from active web auth material.
          const revoked = yield* vault.revokePasskey({ id: passkeyId });
          assert.isNotNull(revoked.revokedAt);
          const afterRevoke = yield* vault.resolveWebAuthMaterialInternal(profile.id);
          assert.strictEqual(afterRevoke.passkeys.length, 0);

          // Reverse state 2: hard-delete removes passkey from snapshot completely.
          yield* vault.deletePasskey({ id: passkeyId });
          const snapshot = yield* vault.getSnapshot();
          assert.strictEqual(snapshot.passkeys?.length ?? 0, 0);

          const audit = yield* vault.listAudit({ limit: 50 });
          const actions = audit.entries.map((entry) => entry.action);
          assert.include(actions, "passkey.register_start");
          assert.include(actions, "passkey.register_complete");
          assert.include(actions, "passkey.revoke");
          assert.include(actions, "passkey.delete");
          assert.isTrue(audit.chainValid);
        });

        return program.pipe(Effect.provide(makeTestLayer(baseDir, fakeBrowser.layer)));
      }),
  );

  it.effect("rejects non-HTTPS and unlisted registration URLs with origin_not_allowed", () =>
    withTempBaseDir((baseDir) => {
      const fakeBrowser = makeFakeBrowserLayer({});

      const program = Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const enrollment = yield* VaultPasskeyEnrollment;

        const profile = yield* vault.upsertCliProfile({
          name: VaultProfileSlug.make("aws-prod"),
          provider: "aws",
          binary: "aws",
          scope: "global",
          sso: {
            authMode: "sso_device_flow",
            allowedAuthOrigins: ["https://myorg.awsapps.com"],
            idpAdapter: "aws_sso",
          },
        });

        const httpExit = yield* Effect.exit(
          enrollment.startPasskeyRegistration({
            profileId: profile.id,
            registrationUrl: "http://myorg.awsapps.com/start",
          }),
        );
        assert.isTrue(Exit.isFailure(httpExit));
        if (Exit.isFailure(httpExit)) {
          const failure = httpExit.cause.reasons[0];
          assert.isTrue(failure?._tag === "Fail" && isVaultOperationError(failure.error));
          if (failure?._tag === "Fail" && isVaultOperationError(failure.error)) {
            assert.strictEqual(failure.error.code, "origin_not_allowed");
          }
        }

        const unlistedExit = yield* Effect.exit(
          enrollment.startPasskeyRegistration({
            profileId: profile.id,
            registrationUrl: "https://phishing.example.com/start",
          }),
        );
        assert.isTrue(Exit.isFailure(unlistedExit));
        if (Exit.isFailure(unlistedExit)) {
          const failure = unlistedExit.cause.reasons[0];
          assert.isTrue(failure?._tag === "Fail" && isVaultOperationError(failure.error));
          if (failure?._tag === "Fail" && isVaultOperationError(failure.error)) {
            assert.strictEqual(failure.error.code, "origin_not_allowed");
          }
        }

        assert.strictEqual(fakeBrowser.states.length, 0);
      });

      return program.pipe(Effect.provide(makeTestLayer(baseDir, fakeBrowser.layer)));
    }),
  );

  it.effect(
    "rejects public-suffix and mismatched RP IDs returned by the virtual authenticator",
    () =>
      withTempBaseDir((baseDir) => {
        const fixture = generateTestFixtureP256Keypair();
        const rawCredIdB64 = Buffer.from(fixture.credentialIdB64Url, "base64url").toString(
          "base64",
        );
        let attempt = 0;

        const fakeBrowser = makeFakeBrowserLayer({
          onPoll: (_pollIndex, state) => {
            if (state.credentials.length === 0) {
              attempt += 1;
              state.credentials.push({
                credentialId: rawCredIdB64,
                isResidentCredential: true,
                rpId: attempt === 1 ? "co.uk" : "evil.example.com",
                privateKey: fixture.privateKeyPkcs8B64,
                signCount: 0,
              });
            }
          },
        });

        const program = Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;
          const enrollment = yield* VaultPasskeyEnrollment;

          const profile = yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("gh-rp-check"),
            provider: "gh",
            binary: "gh",
            scope: "global",
            sso: {
              authMode: "sso_device_flow",
              allowedAuthOrigins: ["https://github.com"],
              idpAdapter: "github",
            },
          });

          for (let i = 0; i < 2; i += 1) {
            const exit = yield* Effect.exit(
              enrollment.startPasskeyRegistration({
                profileId: profile.id,
                registrationUrl: "https://github.com/settings/passkeys",
              }),
            );
            assert.isTrue(Exit.isFailure(exit));
            if (Exit.isFailure(exit)) {
              const failure = exit.cause.reasons[0];
              assert.isTrue(failure?._tag === "Fail" && isVaultOperationError(failure.error));
              if (failure?._tag === "Fail" && isVaultOperationError(failure.error)) {
                assert.strictEqual(failure.error.code, "origin_not_allowed");
              }
            }
          }

          const snapshot = yield* vault.getSnapshot();
          assert.strictEqual(snapshot.passkeys?.length ?? 0, 0);
          assert.isTrue(fakeBrowser.states.every((s) => s.closed));
        });

        return program.pipe(Effect.provide(makeTestLayer(baseDir, fakeBrowser.layer)));
      }),
  );

  it.effect(
    "cancels an active passkey registration cleanly and closes ephemeral browser context",
    () =>
      withTempBaseDir((baseDir) => {
        const enteredPoll = Promise.withResolvers<void>();

        const fakeBrowser = makeFakeBrowserLayer({
          onPoll: () => {
            enteredPoll.resolve();
          },
        });

        const program = Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;
          const enrollment = yield* VaultPasskeyEnrollment;

          const profile = yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("gh-cancel"),
            provider: "gh",
            binary: "gh",
            scope: "global",
            sso: {
              authMode: "sso_device_flow",
              allowedAuthOrigins: ["https://github.com"],
              idpAdapter: "github",
            },
          });

          const fiber = yield* Effect.forkChild(
            enrollment.startPasskeyRegistration({
              profileId: profile.id,
              registrationUrl: "https://github.com/settings/passkeys",
            }),
          );

          yield* Effect.promise(() => enteredPoll.promise);

          const activeSessions = yield* enrollment.listRegistrationSessions();
          assert.strictEqual(activeSessions.length, 1);
          const activeId = activeSessions[0]!.id;
          assert.strictEqual(activeSessions[0]!.status, "awaiting_ceremony");

          yield* enrollment.cancelPasskeyRegistration({ id: activeId });

          const finalSession = yield* Fiber.join(fiber);
          assert.strictEqual(finalSession.status, "cancelled");
          assert.isUndefined(finalSession.passkey);

          const persistedSession = yield* enrollment.getRegistrationSession(activeId);
          assert.strictEqual(persistedSession?.status, "cancelled");
          assert.strictEqual(fakeBrowser.states.length, 1);
          assert.isTrue(fakeBrowser.states[0]!.closed);

          const missingExit = yield* Effect.exit(
            enrollment.cancelPasskeyRegistration({
              id: VaultPasskeyRegistrationId.make("vpr_missing"),
            }),
          );
          assert.isTrue(Exit.isFailure(missingExit));
        });

        return program.pipe(Effect.provide(makeTestLayer(baseDir, fakeBrowser.layer)));
      }),
  );

  it.effect("scrubs sensitive private key material from registration failure errors", () =>
    withTempBaseDir((baseDir) => {
      const fakeBrowser = makeFakeBrowserLayer({
        onGoto: () => {
          throw new Error(
            "CDP failure: -----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEG\n-----END PRIVATE KEY-----",
          );
        },
      });

      const program = Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const enrollment = yield* VaultPasskeyEnrollment;

        const profile = yield* vault.upsertCliProfile({
          name: VaultProfileSlug.make("gh-scrub"),
          provider: "gh",
          binary: "gh",
          scope: "global",
          sso: {
            authMode: "sso_device_flow",
            allowedAuthOrigins: ["https://github.com"],
            idpAdapter: "github",
          },
        });

        const exit = yield* Effect.exit(
          enrollment.startPasskeyRegistration({
            profileId: profile.id,
            registrationUrl: "https://github.com/settings/passkeys",
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons[0];
          assert.isTrue(failure?._tag === "Fail" && isVaultOperationError(failure.error));
          if (failure?._tag === "Fail" && isVaultOperationError(failure.error)) {
            assert.notInclude(failure.error.detail, "MIGHAgEAMBMGByqGSM49AgEG");
            assert.notInclude(failure.error.detail, "BEGIN PRIVATE KEY");
            assert.include(failure.error.detail, "[REDACTED:PRIVATE_KEY]");
          }
        }
      });

      return program.pipe(Effect.provide(makeTestLayer(baseDir, fakeBrowser.layer)));
    }),
  );
});
