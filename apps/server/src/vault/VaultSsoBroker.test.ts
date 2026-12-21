import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  VaultCliProfileId,
  VaultOperationError,
  VaultProfileSlug,
  type VaultCliProfileMetadata,
  type VaultSsoChallenge,
} from "@harpia/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { VaultService } from "./VaultService.ts";
import {
  VaultSsoAutoLoginService,
  VaultSsoBroker,
  layer as vaultSsoBrokerLayer,
  type VaultSsoAuditEntryInput,
  type VaultSsoAutoLoginExecutor,
  type VaultSsoProfileResolution,
} from "./VaultSsoBroker.ts";
import {
  buildSsoCliArgs,
  createSsoParseState,
  feedSsoOutputChunk,
  isSsoLoginInvocation,
  isUrlAllowedByOrigins,
  parseSsoDeviceFlowOutput,
} from "./VaultSsoParsers.ts";

function cleanProcessEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function makeProfile(overrides: Partial<VaultCliProfileMetadata> = {}): VaultCliProfileMetadata {
  return {
    id: VaultCliProfileId.make("cli_test_1"),
    name: VaultProfileSlug.make("aws-prod"),
    provider: "aws",
    binary: process.execPath,
    envMapping: {},
    inlineSecretKeys: [],
    allowedSubcommands: [],
    extraArgs: [],
    sso: {
      authMode: "sso_device_flow",
      allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
      idpAdapter: "aws_sso",
    },
    hasWebCredential: true,
    passkeyCount: 1,
    scope: "global",
    scopeKey: null,
    approvalMode: "auto",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeBrokerTestLayer(options: {
  readonly resolve: (input: {
    readonly profileId?: VaultCliProfileId | undefined;
    readonly profileName?: VaultProfileSlug | undefined;
    readonly projectId?: string | undefined;
    readonly folderPath?: string | undefined;
    readonly cwd?: string | undefined;
    readonly args?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<VaultSsoProfileResolution, VaultOperationError>;
  readonly audits?: Array<VaultSsoAuditEntryInput>;
  readonly autoLogin?: VaultSsoAutoLoginExecutor;
}) {
  const audits = options.audits ?? [];
  const vaultStub = {
    resolveCliProfileForSso: (input: {
      readonly profileId?: VaultCliProfileId | undefined;
      readonly profileName?: VaultProfileSlug | undefined;
      readonly projectId?: string | undefined;
      readonly folderPath?: string | undefined;
      readonly cwd?: string | undefined;
      readonly args?: ReadonlyArray<string> | undefined;
    }) => options.resolve(input),
    recordSsoAuditInternal: (entry: VaultSsoAuditEntryInput) =>
      Effect.sync(() => {
        audits.push(entry);
      }),
  };

  const vaultLayer = Layer.succeed(VaultService, vaultStub as unknown as VaultService["Service"]);
  const autoLoginLayer =
    options.autoLogin !== undefined
      ? Layer.succeed(VaultSsoAutoLoginService, options.autoLogin)
      : Layer.empty;

  return vaultSsoBrokerLayer.pipe(
    Layer.provide(vaultLayer),
    Layer.provide(autoLoginLayer),
    Layer.provide(NodeCrypto.layer),
  );
}

describe("VaultSsoParsers", () => {
  it("parses AWS SSO device flow with user_code query parameter", () => {
    const parsed = parseSsoDeviceFlowOutput(
      "aws",
      "aws_sso",
      "Open https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH in your browser.",
    );
    assert.strictEqual(
      parsed.verificationUrl,
      "https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH",
    );
    assert.strictEqual(parsed.userCode, "ABCD-EFGH");
  });

  it("parses AWS SSO incremental chunks with separate URL and code lines", () => {
    let state = createSsoParseState();
    const first = feedSsoOutputChunk(
      state,
      "\x1b[32mOpen the following URL:\n\nhttps://device.sso.us-east-1.amazonaws.com/\x1b[0m\n",
      "aws",
      "aws_sso",
    );
    assert.isTrue(first.changed);
    assert.strictEqual(first.state.verificationUrl, "https://device.sso.us-east-1.amazonaws.com/");
    assert.isUndefined(first.state.userCode);

    state = first.state;
    const second = feedSsoOutputChunk(
      state,
      "\nThen enter the code:\n\nWXYZ-1234\n",
      "aws",
      "aws_sso",
    );
    assert.isTrue(second.changed);
    assert.strictEqual(second.state.userCode, "WXYZ-1234");
  });

  it("parses GitHub device flow output", () => {
    const parsed = parseSsoDeviceFlowOutput(
      "gh",
      "github",
      "! First copy your one-time code: 1A2B-3C4D\nPress Enter to open https://github.com/login/device in your browser.",
    );
    assert.strictEqual(parsed.verificationUrl, "https://github.com/login/device");
    assert.strictEqual(parsed.userCode, "1A2B-3C4D");
  });

  it("parses Google gcloud auth login output", () => {
    const url =
      "https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=12345.apps.googleusercontent.com";
    const parsed = parseSsoDeviceFlowOutput(
      "gcloud",
      "google",
      `Go to the following link in your browser:\n\n    ${url}\n`,
    );
    assert.strictEqual(parsed.verificationUrl, url);
    assert.isUndefined(parsed.userCode);
  });

  it("parses generic RFC 8628 output", () => {
    const parsed = parseSsoDeviceFlowOutput(
      "custom",
      "generic",
      "Visit https://sso.example.com/device and enter Verification code: QWER-5678",
    );
    assert.strictEqual(parsed.verificationUrl, "https://sso.example.com/device");
    assert.strictEqual(parsed.userCode, "QWER-5678");
  });

  it("enforces strict HTTPS-only origin allowlist checks", () => {
    const allowed = ["https://device.sso.us-east-1.amazonaws.com", "https://github.com"];
    assert.isTrue(
      isUrlAllowedByOrigins(
        "https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH",
        allowed,
      ),
    );
    assert.isTrue(isUrlAllowedByOrigins("https://github.com/login/device", allowed));
    assert.isFalse(isUrlAllowedByOrigins("http://device.sso.us-east-1.amazonaws.com/", allowed));
    assert.isFalse(
      isUrlAllowedByOrigins("https://device.sso.us-east-1.amazonaws.com.evil.com/", allowed),
    );
    assert.isFalse(
      isUrlAllowedByOrigins("https://evil-device.sso.us-east-1.amazonaws.com/", allowed),
    );
    assert.isFalse(isUrlAllowedByOrigins("https://user:pass@github.com/login/device", allowed));
    assert.isFalse(isUrlAllowedByOrigins("not-a-url", allowed));
  });

  it("detects SSO login invocations and normalizes headless flags", () => {
    const awsProfile = makeProfile({ provider: "aws" });
    assert.isTrue(isSsoLoginInvocation(awsProfile, ["sso", "login", "--profile", "dev"]));
    assert.isFalse(isSsoLoginInvocation(awsProfile, ["sts", "get-caller-identity"]));
    assert.deepStrictEqual(buildSsoCliArgs(awsProfile, ["sso", "login"]), [
      "sso",
      "login",
      "--no-browser",
    ]);

    const gcloudProfile = makeProfile({
      provider: "gcloud",
      sso: {
        authMode: "sso_device_flow",
        allowedAuthOrigins: ["https://accounts.google.com"],
        idpAdapter: "google",
      },
    });
    assert.isTrue(isSsoLoginInvocation(gcloudProfile, ["auth", "login"]));
    assert.deepStrictEqual(buildSsoCliArgs(gcloudProfile, ["auth", "login"]), [
      "auth",
      "login",
      "--no-launch-browser",
    ]);

    const { sso: _removed, ...disabledProfile } = makeProfile();
    assert.isFalse(isSsoLoginInvocation(disabledProfile, ["sso", "login"]));
  });
});

describe("VaultSsoBroker", () => {
  it.live(
    "streams challenge before process exit, hands off in async_handoff mode, and cancels cleanly",
    () =>
      Effect.gen(function* () {
        const audits: Array<VaultSsoAuditEntryInput> = [];
        const profile = makeProfile();
        const secretValue = "SUPER_SECRET_TOKEN_999";

        const layer = makeBrokerTestLayer({
          audits,
          resolve: () =>
            Effect.succeed({
              profile,
              childEnv: cleanProcessEnv(),
              scrubTargets: [{ name: "TEST_SECRET", value: secretValue }],
              hasWebCredential: true,
              hasActivePasskey: true,
              allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
            }),
        });

        yield* Effect.gen(function* () {
          const broker = yield* VaultSsoBroker;

          const script = [
            `console.log('debug=${secretValue}');`,
            "console.log('Opening https://device.sso.us-east-1.amazonaws.com/?user_code=LIVE-9999');",
            "setInterval(() => {}, 1000);",
          ].join(" ");

          const result = yield* broker.runSsoCli(
            {
              profileName: profile.name,
              args: ["-e", script],
              waitMode: "async_handoff",
              handoffWaitMs: 4_000,
            },
            { actor: "mcp" },
          );

          assert.isDefined(result.ssoPending);
          assert.strictEqual(
            result.ssoPending?.verificationUrl,
            "https://device.sso.us-east-1.amazonaws.com/?user_code=LIVE-9999",
          );
          assert.strictEqual(result.ssoPending?.userCode, "LIVE-9999");
          assert.isFalse(result.stdout.includes(secretValue));
          assert.isTrue(result.redactedCount >= 1);

          const activeBeforeCancel = yield* broker.getActiveChallenges();
          assert.strictEqual(activeBeforeCancel.length, 1);
          assert.strictEqual(activeBeforeCancel[0]?.status, "pending");
          assert.isTrue(activeBeforeCancel[0]?.originAllowed);

          const cancelled = yield* broker.respondSsoChallenge(
            {
              challengeId: result.ssoPending!.challengeId,
              action: "cancel",
            },
            { actor: "user" },
          );
          assert.strictEqual(cancelled.status, "cancelled");

          const activeAfterCancel = yield* broker.getActiveChallenges();
          assert.strictEqual(activeAfterCancel.length, 0);
          assert.isTrue(audits.some((entry) => entry.action === "sso.challenge_start"));
          assert.isTrue(audits.some((entry) => entry.action === "sso.cancel"));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("filters challenge subscription events by subscriber allowedProjectIds", () =>
    Effect.gen(function* () {
      const globalProfile = makeProfile({
        id: VaultCliProfileId.make("cli_global"),
        name: VaultProfileSlug.make("aws-global"),
        scope: "global",
        scopeKey: null,
      });
      const projectAProfile = makeProfile({
        id: VaultCliProfileId.make("cli_proj_a"),
        name: VaultProfileSlug.make("aws-proj-a"),
        scope: "project",
        scopeKey: "project-a",
      });

      const layer = makeBrokerTestLayer({
        resolve: (input) => {
          const matched =
            input.profileName === projectAProfile.name ? projectAProfile : globalProfile;
          return Effect.succeed({
            profile: matched,
            childEnv: cleanProcessEnv(),
            scrubTargets: [],
            hasWebCredential: true,
            hasActivePasskey: false,
            allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
          });
        },
      });

      yield* Effect.gen(function* () {
        const broker = yield* VaultSsoBroker;
        const subscribedA = yield* Deferred.make<void>();
        const subscribedB = yield* Deferred.make<void>();

        const streamFiberA = yield* broker
          .subscribeChallenges({ allowedProjectIds: new Set(["project-a"]), includeGlobal: true })
          .pipe(
            Stream.tap(() => Deferred.succeed(subscribedA, undefined)),
            Stream.take(4),
            Stream.runCollect,
            Effect.forkChild,
          );

        const streamFiberB = yield* broker
          .subscribeChallenges({ allowedProjectIds: new Set(["project-b"]) })
          .pipe(
            Stream.tap(() => Deferred.succeed(subscribedB, undefined)),
            Stream.take(4),
            Stream.runCollect,
            Effect.forkChild,
          );

        yield* Deferred.await(subscribedA);
        yield* Deferred.await(subscribedB);

        const holdScript =
          "console.log('https://device.sso.us-east-1.amazonaws.com/?user_code=AAAA-BBBB'); setInterval(() => {}, 1000);";

        const resGlobal = yield* broker.runSsoCli(
          {
            profileName: globalProfile.name,
            args: ["-e", holdScript],
            waitMode: "async_handoff",
            handoffWaitMs: 3_000,
          },
          { actor: "mcp" },
        );

        const resProjA = yield* broker.runSsoCli(
          {
            profileName: projectAProfile.name,
            args: ["-e", holdScript],
            waitMode: "async_handoff",
            handoffWaitMs: 3_000,
          },
          { actor: "mcp" },
        );

        const eventsA = yield* Fiber.join(streamFiberA);
        const eventsB = yield* Fiber.join(streamFiberB);

        const lastA = eventsA.at(-1)?.challenges ?? [];
        const lastB = eventsB.at(-1)?.challenges ?? [];

        assert.isTrue(lastA.some((c) => c.profileName === globalProfile.name));
        assert.isTrue(lastA.some((c) => c.profileName === projectAProfile.name));

        assert.isFalse(lastB.some((c) => c.profileName === globalProfile.name));
        assert.isFalse(lastB.some((c) => c.profileName === projectAProfile.name));

        yield* broker.respondSsoChallenge(
          { challengeId: resGlobal.ssoPending!.challengeId, action: "cancel" },
          { actor: "user" },
        );
        yield* broker.respondSsoChallenge(
          { challengeId: resProjA.ssoPending!.challengeId, action: "cancel" },
          { actor: "user" },
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live(
    "handles approve_auto_login transitions (authenticating -> approved and captcha_fallback)",
    () =>
      Effect.gen(function* () {
        const audits: Array<VaultSsoAuditEntryInput> = [];
        const profile = makeProfile();
        const observedStatuses: Array<VaultSsoChallenge["status"]> = [];
        const modeRef: { current: "approve" | "captcha" } = { current: "approve" };
        const startedDeferred = yield* Deferred.make<void>();

        const layer = makeBrokerTestLayer({
          audits,
          resolve: () =>
            Effect.succeed({
              profile,
              childEnv: cleanProcessEnv(),
              scrubTargets: [],
              hasWebCredential: true,
              hasActivePasskey: true,
              allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
            }),
          autoLogin: {
            execute: ({ challenge }) =>
              Effect.gen(function* () {
                observedStatuses.push(challenge.status);
                yield* Deferred.succeed(startedDeferred, undefined);
                if (modeRef.current === "captcha") {
                  return {
                    status: "captcha_fallback" as const,
                    detail: "AWS WAF CAPTCHA detected",
                  };
                }
                return { status: "approved" as const };
              }),
          },
        });

        yield* Effect.gen(function* () {
          const broker = yield* VaultSsoBroker;
          const holdScript =
            "console.log('https://device.sso.us-east-1.amazonaws.com/?user_code=AUTO-1234'); setInterval(() => {}, 1000);";

          // 1. Approved flow
          const res1 = yield* broker.runSsoCli(
            {
              profileName: profile.name,
              args: ["-e", holdScript],
              waitMode: "async_handoff",
              handoffWaitMs: 3_000,
            },
            { actor: "mcp" },
          );
          const id1 = res1.ssoPending!.challengeId;

          // Non-user actor must be rejected.
          const denied = yield* broker
            .respondSsoChallenge(
              { challengeId: id1, action: "approve_auto_login" },
              { actor: "agent" },
            )
            .pipe(Effect.flip);
          assert.strictEqual(denied.code, "approval_required");

          const approved = yield* broker.respondSsoChallenge(
            { challengeId: id1, action: "approve_auto_login" },
            { actor: "user" },
          );
          assert.strictEqual(approved.status, "approved");
          assert.deepStrictEqual(observedStatuses, ["authenticating"]);
          yield* broker.respondSsoChallenge(
            { challengeId: id1, action: "cancel" },
            { actor: "user" },
          );

          // 2. CAPTCHA fallback flow (child stays active for manual completion)
          modeRef.current = "captcha";
          const res2 = yield* broker.runSsoCli(
            {
              profileName: profile.name,
              args: ["-e", holdScript],
              waitMode: "async_handoff",
              handoffWaitMs: 3_000,
            },
            { actor: "mcp" },
          );
          const id2 = res2.ssoPending!.challengeId;

          const fallback = yield* broker.respondSsoChallenge(
            { challengeId: id2, action: "approve_auto_login" },
            { actor: "user" },
          );
          assert.strictEqual(fallback.status, "captcha_fallback");
          assert.isTrue(fallback.captchaDetected);
          assert.strictEqual(fallback.errorMessage, "AWS WAF CAPTCHA detected");

          const activeDuringFallback = yield* broker.getActiveChallenges();
          assert.isTrue(activeDuringFallback.some((c) => c.id === id2));
          assert.isTrue(audits.some((entry) => entry.action === "sso.captcha_fallback"));

          yield* broker.respondSsoChallenge(
            {
              challengeId: id2,
              action: "cancel",
            },
            { actor: "user" },
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "keeps child process alive for manual browser completion when auto-login fails to recognize a sign-in step",
    () =>
      Effect.gen(function* () {
        const profile = makeProfile();
        const layer = makeBrokerTestLayer({
          resolve: () =>
            Effect.succeed({
              profile,
              childEnv: cleanProcessEnv(),
              scrubTargets: [],
              hasWebCredential: true,
              hasActivePasskey: false,
              allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
            }),
          autoLogin: {
            execute: () =>
              Effect.succeed({
                status: "failed" as const,
                detail:
                  "Unrecognized AWS IAM Identity Center sign-in step. Use Open in Browser to finish sign-in.",
              }),
          },
        });

        yield* Effect.gen(function* () {
          const broker = yield* VaultSsoBroker;
          const manualScript =
            "console.log('https://device.sso.us-east-1.amazonaws.com/?user_code=MANU-5678'); setTimeout(() => process.exit(0), 250);";

          const blockingFiber = yield* broker
            .runSsoCli(
              {
                profileName: profile.name,
                args: ["-e", manualScript],
                waitMode: "blocking",
              },
              { actor: "mcp" },
            )
            .pipe(Effect.forkChild);

          const challengeEvent = yield* broker.subscribeChallenges().pipe(
            Stream.filter((event) =>
              event.challenges.some((entry) => entry.userCode === "MANU-5678"),
            ),
            Stream.runHead,
          );
          const challengeId =
            challengeEvent._tag === "Some"
              ? (challengeEvent.value.challenges.find((entry) => entry.userCode === "MANU-5678")
                  ?.id ?? null)
              : null;
          assert.isNotNull(challengeId);

          const fallback = yield* broker.respondSsoChallenge(
            { challengeId: challengeId!, action: "approve_auto_login" },
            { actor: "user" },
          );
          assert.strictEqual(fallback.status, "captcha_fallback");
          assert.isFalse(fallback.captchaDetected);
          assert.strictEqual(
            fallback.errorMessage,
            "Unrecognized AWS IAM Identity Center sign-in step. Use Open in Browser to finish sign-in.",
          );

          // Child process stays alive and completes successfully when the user finishes in browser.
          const finalResult = yield* Fiber.join(blockingFiber);
          assert.strictEqual(finalResult.exitCode, 0);
          assert.isUndefined(finalResult.ssoPending);
        }).pipe(Effect.provide(layer));
      }),
  );
});
