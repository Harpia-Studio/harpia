// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Local HTTP fixture server and fake Playwright harness run outside the Effect runtime.
import * as NodeHttp from "node:http";
import { assert, describe, it } from "@effect/vitest";
import {
  VaultCliProfileId,
  VaultOperationError,
  VaultPasskeyId,
  VaultProfileSlug,
  VaultSsoChallengeId,
  VaultWebCredentialId,
  type VaultSsoChallenge,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { BrowserContext, CDPSession, Page, Route } from "playwright-core";

import {
  HeadlessBrowserContextProvider,
  type EphemeralHeadlessBrowserLease,
} from "../preview/ServerBrowser.ts";
import { VaultService } from "./VaultService.ts";
import { VaultSsoAutoLoginService, type VaultSsoAuditEntryInput } from "./VaultSsoBroker.ts";
import { generateTotp } from "./VaultTotp.ts";
import {
  VaultWebAuthnRunner,
  base64UrlToBase64,
  isOriginAllowed,
  layer as productionRunnerLayer,
  layerAutoLogin,
  layerWithOptions,
} from "./VaultWebAuthnRunner.ts";

const isVaultOperationError = Schema.is(VaultOperationError);

interface StoredVirtualCredential {
  readonly credentialId: string;
  readonly rpId: string;
  readonly privateKey: string;
  readonly userHandle?: string;
  signCount: number;
}

interface FakeBrowserHarness {
  readonly lease: EphemeralHeadlessBrowserLease;
  readonly state: {
    closed: boolean;
    cdpMethods: Array<string>;
    credentials: Array<StoredVirtualCredential>;
    abortedUrls: Array<string>;
  };
}

function createFakeHttpBrowserHarness(options: {
  readonly onPasskeyTrigger?: () => string;
  readonly throwOnStepContaining?: { readonly selector: string; readonly errorMessage: string };
  readonly revealHtmlAfterPolls?: number;
}): FakeBrowserHarness {
  const state = {
    closed: false,
    cdpMethods: [] as Array<string>,
    credentials: [] as Array<StoredVirtualCredential>,
    abortedUrls: [] as Array<string>,
  };

  let currentUrl = "about:blank";
  let currentHtml = "";
  let pollsSinceNavigation = 0;
  const formValues = new Map<string, string>();
  let routeHandler: ((route: Route) => Promise<void> | void) | null = null;
  const mainFrame = { name: () => "" };

  const visibleHtml = (): string => {
    if (
      options.revealHtmlAfterPolls !== undefined &&
      pollsSinceNavigation < options.revealHtmlAfterPolls
    ) {
      return '<div id="root">Loading...</div>';
    }
    return currentHtml;
  };

  const runRouteGuard = async (targetUrl: string): Promise<boolean> => {
    if (routeHandler === null) return true;
    let aborted = false;
    const route = {
      request: () => ({
        url: () => targetUrl,
        isNavigationRequest: () => true,
        frame: () => mainFrame,
      }),
      abort: async () => {
        aborted = true;
        state.abortedUrls.push(targetUrl);
      },
      continue: async () => {
        // Allowed.
      },
    } as unknown as Route;
    await routeHandler(route);
    return !aborted;
  };

  const navigate = async (
    targetUrl: string,
    init?: { readonly method?: string; readonly body?: string },
  ): Promise<void> => {
    let nextUrl = targetUrl;
    let method = init?.method ?? "GET";
    let body = init?.body;

    for (let hops = 0; hops < 6; hops += 1) {
      const allowed = await runRouteGuard(nextUrl);
      if (!allowed) {
        throw new Error(`net::ERR_BLOCKED_BY_CLIENT at ${nextUrl}`);
      }
      const response = await fetch(nextUrl, {
        method,
        ...(body !== undefined
          ? {
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body,
            }
          : {}),
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (location === null) {
          throw new Error(`Redirect response missing location header at ${nextUrl}`);
        }
        nextUrl = new URL(location, nextUrl).toString();
        method = "GET";
        body = undefined;
        continue;
      }
      currentUrl = nextUrl;
      currentHtml = await response.text();
      pollsSinceNavigation = 0;
      formValues.clear();
      return;
    }
    throw new Error("Too many redirects in test harness");
  };

  const matchSelectorInHtml = (selector: string): boolean => {
    const html = visibleHtml();
    if (selector === "body") return html.length > 0;
    const nameMatch = /\[name="([^"]+)"\]/.exec(selector);
    if (nameMatch?.[1] !== undefined) {
      return html.includes(`name="${nameMatch[1]}"`);
    }
    if (selector.includes('input#awsui-input-0:not([type="password"])')) {
      return html.includes('id="awsui-input-0"') && !html.includes('type="password"');
    }
    if (selector === 'input[type="password"]') {
      return html.includes('type="password"');
    }
    if (selector === 'input[id^="awsui-input-"][type="text"]') {
      return html.includes('id="awsui-input-') && html.includes('type="text"');
    }
    const idMatch = /#([A-Za-z0-9_-]+)/.exec(selector);
    if (idMatch?.[1] !== undefined) {
      return html.includes(`id="${idMatch[1]}"`);
    }
    const testIdMatch = /\[data-testid="([^"]+)"\]/.exec(selector);
    if (testIdMatch?.[1] !== undefined) {
      return html.includes(`data-testid="${testIdMatch[1]}"`);
    }
    const srcMatch = /iframe\[src\*="([^"]+)"\]/.exec(selector);
    if (srcMatch?.[1] !== undefined) {
      return html.includes("<iframe") && html.includes(srcMatch[1]);
    }
    if (selector === "[data-captcha]") {
      return html.includes("data-captcha");
    }
    if (selector === 'button[type="submit"]') {
      return html.includes('type="submit"');
    }
    return false;
  };

  const extractInputNameForSelector = (selector: string): string => {
    const nameMatch = /\[name="([^"]+)"\]/.exec(selector);
    if (nameMatch?.[1] !== undefined) return nameMatch[1];
    const idMatch = /#([A-Za-z0-9_-]+)/.exec(selector);
    if (idMatch?.[1] !== undefined) return idMatch[1];
    const htmlIdMatch = /<input[^>]*id="([^"]+)"/i.exec(visibleHtml());
    if (htmlIdMatch?.[1] !== undefined) return htmlIdMatch[1];
    return selector;
  };

  const extractFormAction = (): string => {
    const actionMatch = /<form[^>]*action="([^"]+)"/i.exec(currentHtml);
    return actionMatch?.[1] !== undefined
      ? new URL(actionMatch[1], currentUrl).toString()
      : currentUrl;
  };

  const stripHtmlToText = (html: string): string =>
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const page = {
    url: () => {
      pollsSinceNavigation += 1;
      return currentUrl;
    },
    mainFrame: () => mainFrame,
    route: async (_pattern: string, handler: (route: Route) => Promise<void> | void) => {
      routeHandler = handler;
    },
    goto: async (url: string) => {
      await navigate(url);
    },
    locator: (selector: string) => {
      const api = {
        first: () => api,
        count: async () => (matchSelectorInHtml(selector) ? 1 : 0),
        isVisible: async () => matchSelectorInHtml(selector),
        innerText: async () => stripHtmlToText(visibleHtml()),
        fill: async (value: string) => {
          if (
            options.throwOnStepContaining !== undefined &&
            selector === options.throwOnStepContaining.selector
          ) {
            throw new Error(options.throwOnStepContaining.errorMessage);
          }
          formValues.set(extractInputNameForSelector(selector), value);
        },
        click: async () => {
          if (
            options.throwOnStepContaining !== undefined &&
            selector === options.throwOnStepContaining.selector
          ) {
            throw new Error(options.throwOnStepContaining.errorMessage);
          }
          if (selector.includes("passkey-signin-button")) {
            for (const cred of state.credentials) {
              cred.signCount += 1;
            }
            const nextPath = options.onPasskeyTrigger?.() ?? "/confirm";
            await navigate(new URL(nextPath, currentUrl).toString());
            return;
          }
          const params = new URLSearchParams();
          for (const [k, v] of formValues.entries()) {
            params.set(k, v);
          }
          await navigate(extractFormAction(), {
            method: "POST",
            body: params.toString(),
          });
        },
      };
      return api;
    },
  } as unknown as Page;

  const cdp = {
    send: async (method: string, params?: Record<string, unknown>) => {
      state.cdpMethods.push(method);
      if (method === "WebAuthn.enable") {
        return {};
      }
      if (method === "WebAuthn.addVirtualAuthenticator") {
        return { authenticatorId: "vauth_test_1" };
      }
      if (method === "WebAuthn.addCredential") {
        const cred = params?.credential as StoredVirtualCredential;
        state.credentials.push({ ...cred });
        return {};
      }
      if (method === "WebAuthn.getCredentials") {
        return {
          credentials: state.credentials.map((cred) => ({
            credentialId: cred.credentialId,
            isResidentCredential: true,
            rpId: cred.rpId,
            privateKey: cred.privateKey,
            userHandle: cred.userHandle,
            signCount: cred.signCount,
          })),
        };
      }
      return {};
    },
  } as unknown as CDPSession;

  const lease: EphemeralHeadlessBrowserLease = {
    context: {} as BrowserContext,
    page,
    cdp,
    close: async () => {
      state.closed = true;
    },
  };

  return { lease, state };
}

function startLocalFixtureServer(handlers: {
  readonly expectedCode?: string;
  readonly expectedUsername?: string;
  readonly expectedPassword?: string;
  readonly totpSecret?: string;
  readonly evilRedirectUrl?: string;
  readonly onPasswordReceived?: (password: string) => void;
}): Promise<{
  readonly origin: string;
  readonly close: () => Promise<void>;
  readonly received: {
    deviceCode: string | null;
    username: string | null;
    password: string | null;
    totp: string | null;
    confirmed: boolean;
  };
}> {
  const received = {
    deviceCode: null as string | null,
    username: null as string | null,
    password: null as string | null,
    totp: null as string | null,
    confirmed: false,
  };

  const readForm = (req: NodeHttp.IncomingMessage): Promise<URLSearchParams> =>
    new Promise((resolve) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
      });
    });

  const server = NodeHttp.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/device") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<form action="/device" method="post"><input name="userCode" /><button id="cli_verification_btn" type="submit">Next</button></form>',
      );
      return;
    }
    if (req.method === "POST" && url === "/device") {
      const form = await readForm(req);
      received.deviceCode = form.get("userCode");
      if (handlers.expectedCode !== undefined && received.deviceCode !== handlers.expectedCode) {
        res.writeHead(400, { "content-type": "text/html" });
        res.end("<p>Invalid device code</p>");
        return;
      }
      res.writeHead(302, { location: "/login" });
      res.end();
      return;
    }
    if (req.method === "GET" && url === "/login") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<form action="/login" method="post"><input name="username" /><input name="password" type="password" /><button id="signin_button" type="submit">Sign in</button></form>',
      );
      return;
    }
    if (req.method === "POST" && url === "/login") {
      const form = await readForm(req);
      received.username = form.get("username");
      received.password = form.get("password");
      if (received.password !== null) {
        handlers.onPasswordReceived?.(received.password);
      }
      if (
        (handlers.expectedUsername !== undefined &&
          received.username !== handlers.expectedUsername) ||
        (handlers.expectedPassword !== undefined && received.password !== handlers.expectedPassword)
      ) {
        res.writeHead(401, { "content-type": "text/html" });
        res.end("<p>Invalid credentials</p>");
        return;
      }
      res.writeHead(302, { location: "/mfa" });
      res.end();
      return;
    }
    if (req.method === "GET" && url === "/mfa") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<form action="/mfa" method="post"><input name="mfaCode" /><button id="mfa_submit" type="submit">Verify</button></form>',
      );
      return;
    }
    if (req.method === "POST" && url === "/mfa") {
      const form = await readForm(req);
      received.totp = form.get("mfaCode");
      if (handlers.totpSecret !== undefined) {
        const expected = generateTotp(handlers.totpSecret);
        if (received.totp !== expected) {
          res.writeHead(401, { "content-type": "text/html" });
          res.end("<p>Invalid TOTP</p>");
          return;
        }
      }
      res.writeHead(302, { location: "/passkey" });
      res.end();
      return;
    }
    if (req.method === "GET" && url === "/passkey") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<button data-testid="passkey-signin-button" type="button">Sign in with passkey</button>',
      );
      return;
    }
    if (req.method === "GET" && url === "/confirm") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<form action="/confirm" method="post"><button id="cli_login_button" type="submit">Allow</button></form>',
      );
      return;
    }
    if (req.method === "POST" && url === "/confirm") {
      received.confirmed = true;
      res.writeHead(302, { location: "/approved" });
      res.end();
      return;
    }
    if (req.method === "GET" && url === "/approved") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<div data-testid="sso-approved">Request approved. You can close this window.</div>');
      return;
    }
    if (req.method === "GET" && url === "/redirect-evil") {
      res.writeHead(302, {
        location: handlers.evilRedirectUrl ?? "https://phishing.example.com/login",
      });
      res.end();
      return;
    }
    if (req.method === "GET" && url === "/captcha") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<div data-captcha="true"><iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe><p>Verify you are human</p></div>',
      );
      return;
    }
    if (req.method === "GET" && url === "/aws-spa-user") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<form action="/aws-spa-user" method="post"><input id="awsui-input-0" type="text" /><button data-testid="test-primary-button" type="submit">Next</button></form>',
      );
      return;
    }
    if (req.method === "POST" && url === "/aws-spa-user") {
      const form = await readForm(req);
      received.username = form.get("awsui-input-0");
      res.writeHead(302, { location: "/aws-spa-pass" });
      res.end();
      return;
    }
    if (req.method === "GET" && url === "/aws-spa-pass") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<form action="/aws-spa-pass" method="post"><input id="awsui-input-0" type="password" /><button data-testid="test-primary-button" type="submit">Sign in</button></form>',
      );
      return;
    }
    if (req.method === "POST" && url === "/aws-spa-pass") {
      const form = await readForm(req);
      received.password = form.get("awsui-input-0");
      res.writeHead(302, { location: "/aws-spa-totp" });
      res.end();
      return;
    }
    if (req.method === "GET" && url === "/aws-spa-totp") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<form action="/aws-spa-totp" method="post"><input id="awsui-input-0" type="text" /><button data-testid="test-primary-button" type="submit">Verify</button></form>',
      );
      return;
    }
    if (req.method === "POST" && url === "/aws-spa-totp") {
      const form = await readForm(req);
      received.totp = form.get("awsui-input-0");
      if (
        handlers.totpSecret !== undefined &&
        received.totp !== generateTotp(handlers.totpSecret)
      ) {
        res.writeHead(401, { "content-type": "text/html" });
        res.end("<p>Invalid TOTP</p>");
        return;
      }
      res.writeHead(302, { location: "/confirm" });
      res.end();
      return;
    }
    if (req.method === "GET" && url.startsWith("/unrecognized")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<h1>Custom interstitial</h1><p>Nothing automated here</p>");
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Failed to bind local fixture server"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        received,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function makeChallenge(
  verificationUrl: string,
  userCode: string | null = "ABCD-EFGH",
): VaultSsoChallenge {
  return {
    id: VaultSsoChallengeId.make("sso_test_1"),
    profileId: VaultCliProfileId.make("cli_aws_1"),
    profileName: VaultProfileSlug.make("aws-prod"),
    provider: "aws",
    scope: "global",
    projectId: null,
    threadId: "thread_1",
    verificationUrl,
    userCode,
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:10:00.000Z",
    status: "authenticating",
    hasAutoLoginCredentials: true,
    hasPasskey: true,
    originAllowed: true,
    captchaDetected: false,
  };
}

function makeTestLayers(options: {
  readonly harness: FakeBrowserHarness;
  readonly password?: string;
  readonly totpSecret?: string;
  readonly passkeyRpId?: string;
  readonly passkeyPrivateKey?: string;
  readonly initialSignCounter?: number;
  readonly allowLoopbackHttpForTest?: boolean;
  readonly webCredentialAllowedOrigins?: ReadonlyArray<string>;
  readonly idleStepTimeoutMs?: number;
}) {
  const audits: Array<VaultSsoAuditEntryInput> = [];
  const signCounterUpdates: Array<{ readonly id: VaultPasskeyId; readonly signCounter: number }> =
    [];

  const vaultStub = {
    resolveWebAuthMaterialInternal: () =>
      Effect.succeed({
        webCredential: {
          id: VaultWebCredentialId.make("wcred_1"),
          username: "dev@example.com",
          password: options.password ?? "S3cr3t-Passw0rd!",
          totpSecret: options.totpSecret ?? "JBSWY3DPEHPK3PXP",
          allowedAuthOrigins: options.webCredentialAllowedOrigins ?? [],
        },
        passkeys: [
          {
            id: VaultPasskeyId.make("pkey_1"),
            rpId: options.passkeyRpId ?? "127.0.0.1",
            rpName: "Local IdP",
            credentialIdB64Url: "Y3JlZF9pZF90ZXN0XzE",
            userHandleB64Url: "dXNlcl9oYW5kbGVfMQ",
            privateKeyPkcs8B64: options.passkeyPrivateKey ?? "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEH",
            signCounter: options.initialSignCounter ?? 4,
          },
        ],
      }),
    updatePasskeySignCounterInternal: (input: {
      readonly id: VaultPasskeyId;
      readonly signCounter: number;
    }) =>
      Effect.sync(() => {
        signCounterUpdates.push(input);
      }),
    recordSsoAuditInternal: (entry: VaultSsoAuditEntryInput) =>
      Effect.sync(() => {
        audits.push(entry);
      }),
  };

  const vaultLayer = Layer.succeed(VaultService, vaultStub as unknown as VaultService["Service"]);
  const browserLayer = Layer.succeed(HeadlessBrowserContextProvider, {
    acquireEphemeralContext: () => Effect.succeed(options.harness.lease),
  });
  const runnerLayer =
    options.allowLoopbackHttpForTest === false
      ? productionRunnerLayer
      : layerWithOptions({
          allowLoopbackHttpForTest: options.allowLoopbackHttpForTest ?? true,
          stepTimeoutMs: 2_000,
          ...(options.idleStepTimeoutMs !== undefined
            ? { idleStepTimeoutMs: options.idleStepTimeoutMs }
            : {}),
          totalTimeoutMs: 5_000,
        });

  const fullRunnerLayer = runnerLayer.pipe(Layer.provide(Layer.merge(vaultLayer, browserLayer)));
  const autoLoginServiceLayer = layerAutoLogin.pipe(Layer.provide(fullRunnerLayer));

  return {
    layer: Layer.merge(fullRunnerLayer, autoLoginServiceLayer),
    audits,
    signCounterUpdates,
  };
}

describe("VaultWebAuthnRunner", () => {
  it("enforces HTTPS-only origin allowlist by default and allows loopback HTTP only in test mode", () => {
    assert.isTrue(
      isOriginAllowed("https://device.sso.us-east-1.amazonaws.com/x", [
        "https://device.sso.us-east-1.amazonaws.com",
      ]),
    );
    assert.isFalse(
      isOriginAllowed("http://127.0.0.1:4321/device", ["http://127.0.0.1:4321"], false),
    );
    assert.isTrue(isOriginAllowed("http://127.0.0.1:4321/device", ["http://127.0.0.1:4321"], true));
    assert.isFalse(
      isOriginAllowed("http://evil.example.com/device", ["http://evil.example.com"], true),
    );
    assert.strictEqual(base64UrlToBase64("Y3JlZF9pZF90ZXN0XzE"), "Y3JlZF9pZF90ZXN0XzE=");
  });

  it.live(
    "completes device-code + username/password + TOTP + WebAuthn assertion and persists incremented signCounter",
    () =>
      Effect.gen(function* () {
        const totpSecret = "JBSWY3DPEHPK3PXP";
        const fixture = yield* Effect.promise(() =>
          startLocalFixtureServer({
            expectedCode: "ABCD-EFGH",
            expectedUsername: "dev@example.com",
            expectedPassword: "S3cr3t-Passw0rd!",
            totpSecret,
          }),
        );

        const harness = createFakeHttpBrowserHarness({});
        const testEnv = makeTestLayers({
          harness,
          password: "S3cr3t-Passw0rd!",
          totpSecret,
          passkeyRpId: "127.0.0.1",
          initialSignCounter: 7,
          webCredentialAllowedOrigins: [fixture.origin],
        });

        const result = yield* Effect.gen(function* () {
          const runner = yield* VaultWebAuthnRunner;
          return yield* runner.runAutoLogin({
            challenge: makeChallenge(`${fixture.origin}/device`, "ABCD-EFGH"),
            allowedAuthOrigins: [fixture.origin],
            idpAdapter: "aws_sso",
          });
        }).pipe(
          Effect.provide(testEnv.layer),
          Effect.ensuring(Effect.promise(() => fixture.close())),
        );

        assert.strictEqual(result.outcome, "approved");
        if (result.outcome === "approved") {
          assert.strictEqual(result.updatedPasskeyCount, 1);
        }
        assert.strictEqual(fixture.received.deviceCode, "ABCD-EFGH");
        assert.strictEqual(fixture.received.username, "dev@example.com");
        assert.strictEqual(fixture.received.password, "S3cr3t-Passw0rd!");
        assert.isNotNull(fixture.received.totp);
        assert.isTrue(fixture.received.confirmed);
        assert.isTrue(harness.state.closed);
        assert.include(harness.state.cdpMethods, "WebAuthn.enable");
        assert.include(harness.state.cdpMethods, "WebAuthn.addVirtualAuthenticator");
        assert.include(harness.state.cdpMethods, "WebAuthn.addCredential");
        assert.include(harness.state.cdpMethods, "WebAuthn.getCredentials");
        assert.deepStrictEqual(testEnv.signCounterUpdates, [
          { id: VaultPasskeyId.make("pkey_1"), signCounter: 8 },
        ]);
        assert.isTrue(testEnv.audits.some((entry) => entry.action === "passkey.use"));
      }),
  );

  it.live(
    "aborts immediately with origin_not_allowed on unlisted-origin redirect before typing password",
    () =>
      Effect.gen(function* () {
        let passwordLeakedToEvilServer = false;
        const evilServer = yield* Effect.promise(() =>
          startLocalFixtureServer({
            onPasswordReceived: () => {
              passwordLeakedToEvilServer = true;
            },
          }),
        );
        const idpServer = yield* Effect.promise(() =>
          startLocalFixtureServer({
            evilRedirectUrl: `${evilServer.origin}/login`,
          }),
        );

        const harness = createFakeHttpBrowserHarness({});
        const testEnv = makeTestLayers({ harness });

        const exit = yield* Effect.gen(function* () {
          const runner = yield* VaultWebAuthnRunner;
          return yield* runner.runAutoLogin({
            challenge: makeChallenge(`${idpServer.origin}/redirect-evil`),
            allowedAuthOrigins: [idpServer.origin],
            idpAdapter: "aws_sso",
          });
        }).pipe(
          Effect.provide(testEnv.layer),
          Effect.exit,
          Effect.ensuring(
            Effect.promise(async () => {
              await idpServer.close();
              await evilServer.close();
            }),
          ),
        );

        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
          assert.isTrue(isVaultOperationError(failure));
          if (isVaultOperationError(failure)) {
            assert.strictEqual(failure.code, "origin_not_allowed");
          }
        }
        assert.isFalse(passwordLeakedToEvilServer);
        assert.isTrue(harness.state.closed);
        assert.include(harness.state.abortedUrls, `${evilServer.origin}/login`);
        assert.isTrue(testEnv.audits.some((entry) => entry.action === "sso.origin_blocked"));
      }),
  );

  it.live(
    "detects CAPTCHA, aborts immediately to captcha_fallback, audits sso.captcha_fallback, and closes context",
    () =>
      Effect.gen(function* () {
        const fixture = yield* Effect.promise(() => startLocalFixtureServer({}));
        const harness = createFakeHttpBrowserHarness({});
        const testEnv = makeTestLayers({ harness });

        const outcome = yield* Effect.gen(function* () {
          const autoLogin = yield* VaultSsoAutoLoginService;
          return yield* autoLogin.execute({
            challenge: makeChallenge(`${fixture.origin}/captcha`),
            allowedAuthOrigins: [fixture.origin],
          });
        }).pipe(
          Effect.provide(testEnv.layer),
          Effect.ensuring(Effect.promise(() => fixture.close())),
        );

        assert.strictEqual(outcome.status, "captcha_fallback");
        if (outcome.status === "captcha_fallback") {
          assert.include(outcome.detail.toLowerCase(), "captcha");
        }
        assert.isTrue(harness.state.closed);
        assert.isTrue(testEnv.audits.some((entry) => entry.action === "sso.captcha_fallback"));
      }),
  );

  it.live(
    "scrubs passwords, active 6-digit TOTP codes, and PEM PKCS#8 private key headers from errors",
    () =>
      Effect.gen(function* () {
        const password = "UltraSecretPassword#99";
        const totpSecret = "JBSWY3DPEHPK3PXP";
        const activeTotp = generateTotp(totpSecret);
        const pemBlock =
          "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEH\n-----END PRIVATE KEY-----";

        const fixture = yield* Effect.promise(() => startLocalFixtureServer({}));
        const harness = createFakeHttpBrowserHarness({
          throwOnStepContaining: {
            selector: 'input[name="userCode"]',
            errorMessage: `Boom password=${password} totp=${activeTotp} key=${pemBlock}`,
          },
        });
        const testEnv = makeTestLayers({
          harness,
          password,
          totpSecret,
          passkeyPrivateKey: "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEH",
        });

        const exit = yield* Effect.gen(function* () {
          const runner = yield* VaultWebAuthnRunner;
          return yield* runner.runAutoLogin({
            challenge: makeChallenge(`${fixture.origin}/device`, "ABCD-EFGH"),
            allowedAuthOrigins: [fixture.origin],
            idpAdapter: "aws_sso",
          });
        }).pipe(
          Effect.provide(testEnv.layer),
          Effect.exit,
          Effect.ensuring(Effect.promise(() => fixture.close())),
        );

        assert.isTrue(Exit.isFailure(exit));
        assert.isTrue(harness.state.closed);
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
          assert.isTrue(isVaultOperationError(failure));
          if (isVaultOperationError(failure)) {
            assert.notInclude(failure.detail, password);
            assert.notInclude(failure.detail, activeTotp);
            assert.notInclude(failure.detail, "BEGIN PRIVATE KEY");
            assert.notInclude(failure.detail, "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEH");
            assert.include(failure.detail, "[REDACTED:WEB_PASSWORD]");
            assert.include(failure.detail, "[REDACTED:TOTP_CODE]");
            assert.include(failure.detail, "[REDACTED:PRIVATE_KEY]");
          }
        }
      }),
  );

  it.live(
    "waits for delayed SPA hydration and advances through Cloudscape awsui-input-0 username, password, and TOTP steps",
    () =>
      Effect.gen(function* () {
        const totpSecret = "JBSWY3DPEHPK3PXP";
        const fixture = yield* Effect.promise(() =>
          startLocalFixtureServer({
            expectedUsername: "dev@example.com",
            expectedPassword: "S3cr3t-Passw0rd!",
            totpSecret,
          }),
        );

        const harness = createFakeHttpBrowserHarness({
          revealHtmlAfterPolls: 5,
        });
        const testEnv = makeTestLayers({
          harness,
          password: "S3cr3t-Passw0rd!",
          totpSecret,
          webCredentialAllowedOrigins: [fixture.origin],
          idleStepTimeoutMs: 1_500,
        });

        const result = yield* Effect.gen(function* () {
          const runner = yield* VaultWebAuthnRunner;
          return yield* runner.runAutoLogin({
            challenge: makeChallenge(`${fixture.origin}/aws-spa-user`, null),
            allowedAuthOrigins: [fixture.origin],
            idpAdapter: "aws_sso",
          });
        }).pipe(
          Effect.provide(testEnv.layer),
          Effect.ensuring(Effect.promise(() => fixture.close())),
        );

        assert.strictEqual(result.outcome, "approved");
        assert.strictEqual(fixture.received.username, "dev@example.com");
        assert.strictEqual(fixture.received.password, "S3cr3t-Passw0rd!");
        assert.strictEqual(fixture.received.totp, generateTotp(totpSecret));
        assert.isTrue(fixture.received.confirmed);
        assert.isTrue(harness.state.closed);
      }),
  );

  it.live(
    "reports safe origin+pathname without query params when a sign-in step remains unrecognized",
    () =>
      Effect.gen(function* () {
        const fixture = yield* Effect.promise(() => startLocalFixtureServer({}));
        const harness = createFakeHttpBrowserHarness({});
        const testEnv = makeTestLayers({
          harness,
          idleStepTimeoutMs: 150,
        });

        const result = yield* Effect.gen(function* () {
          const runner = yield* VaultWebAuthnRunner;
          return yield* runner.runAutoLogin({
            challenge: makeChallenge(
              `${fixture.origin}/unrecognized?client_secret=topsecret123`,
              null,
            ),
            allowedAuthOrigins: [fixture.origin],
            idpAdapter: "aws_sso",
          });
        }).pipe(
          Effect.provide(testEnv.layer),
          Effect.ensuring(Effect.promise(() => fixture.close())),
        );

        assert.strictEqual(result.outcome, "failed");
        if (result.outcome === "failed") {
          assert.include(
            result.detail,
            `Unrecognized AWS IAM Identity Center sign-in step at ${fixture.origin}/unrecognized`,
          );
          assert.notInclude(result.detail, "topsecret123");
          assert.notInclude(result.detail, "client_secret");
        }
        assert.isTrue(harness.state.closed);
      }),
  );
});
