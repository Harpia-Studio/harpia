import {
  type VaultCliProfileId,
  type VaultCliSsoIdpAdapter,
  VaultOperationError,
  type VaultPasskeyId,
  type VaultSsoChallenge,
} from "@harpia/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import type { Locator, Page, Route } from "playwright-core";

import {
  type EphemeralHeadlessBrowserLease,
  HeadlessBrowserContextProvider,
} from "../preview/ServerBrowser.ts";
import { scrubSensitiveMaterial, type ScrubTarget } from "./VaultScrubber.ts";
import { VaultService } from "./VaultService.ts";
import { VaultSsoAutoLoginService, type VaultSsoAutoLoginOutcome } from "./VaultSsoBroker.ts";
import {
  detectCaptchaOrUnfamiliarMfa,
  detectIdpSuccess,
  resolveIdpAdapter,
  type IdpAdapter,
} from "./VaultSsoIdpAdapters.ts";
import { expandTrustedAuthOrigins } from "./VaultSsoParsers.ts";
import { generateTotp, generateTotpWindow } from "./VaultTotp.ts";

const MAX_STEP_ITERATIONS = 20;
const DEFAULT_IDLE_STEP_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_POLL_DELAY_MS = 200;

const AWS_COOKIE_DECLINE_SELECTORS: ReadonlyArray<string> = [
  '[data-id="awsccc-cb-btn-decline"]',
  '#awsccc-cb-c button:has-text("Decline")',
  '[role="dialog"] button:has-text("Decline")',
  '[aria-label*="cookie" i] button:has-text("Decline")',
];

const AWS_MFA_SWITCHER_SELECTORS: ReadonlyArray<string> = [
  'a:has-text("Choose another")',
  'button:has-text("Choose another")',
  'a:has-text("another MFA")',
  'button:has-text("another MFA")',
  'a:has-text("different MFA")',
  'button:has-text("different MFA")',
  'a:has-text("Sign in another way")',
  'button:has-text("Sign in another way")',
  'a:has-text("Try another way")',
  'button:has-text("Try another way")',
  'a:has-text("Use a different")',
  'button:has-text("Use a different")',
  'a:has-text("Authenticator app")',
  'button:has-text("Authenticator app")',
];

const AWS_TOTP_RADIO_SELECTORS: ReadonlyArray<string> = [
  'input[type="radio"][value="TOTP"]',
  'label:has-text("Authenticator app")',
];

const AWS_PASSKEY_RADIO_SELECTORS: ReadonlyArray<string> = [
  'input[type="radio"][value="WEBAUTHN_PLATFORM_AUTHENTICATOR"]',
  'input[type="radio"][value="WEBAUTHN_SECURITY_KEY"]',
  'label:has-text("Built-in authenticator")',
  'label:has-text("Security key")',
  'label:has-text("Passkey")',
  'input[value*="WEBAUTHN" i]',
  'input[value*="FIDO" i]',
];

export interface VaultWebAuthnRunnerOptions {
  /**
   * Test-only opt-in allowing exact `http://127.0.0.1:<port>` or `http://localhost:<port>`
   * entries in `allowedAuthOrigins`. Never enabled in the default production layer.
   */
  readonly allowLoopbackHttpForTest?: boolean | undefined;
  readonly stepTimeoutMs?: number | undefined;
  readonly idleStepTimeoutMs?: number | undefined;
  readonly totalTimeoutMs?: number | undefined;
}

export interface VaultWebAuthnRunInput {
  readonly challenge: VaultSsoChallenge;
  readonly allowedAuthOrigins: ReadonlyArray<string>;
  readonly idpAdapter?: VaultCliSsoIdpAdapter | undefined;
}

export type VaultWebAuthnRunResult =
  | { readonly outcome: "approved"; readonly updatedPasskeyCount: number }
  | { readonly outcome: "captcha_fallback"; readonly detail: string }
  | { readonly outcome: "failed"; readonly detail: string };

export class VaultWebAuthnRunner extends Context.Service<
  VaultWebAuthnRunner,
  {
    readonly runAutoLogin: (
      input: VaultWebAuthnRunInput,
    ) => Effect.Effect<VaultWebAuthnRunResult, VaultOperationError>;
  }
>()("harpia/vault/VaultWebAuthnRunner") {}

interface InjectedPasskeyTracker {
  readonly id: VaultPasskeyId;
  readonly rpId: string;
  readonly credentialIdB64: string;
  lastPersistedSignCounter: number;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]";
}

function extractLoopbackRedirectOrigin(verificationUrl: string): string | null {
  try {
    const parsed = new URL(verificationUrl);
    const rawRedirect = parsed.searchParams.get("redirect_uri")?.trim();
    if (!rawRedirect) return null;
    const redirectUrl = new URL(rawRedirect);
    if (redirectUrl.protocol === "http:" && isLoopbackHost(redirectUrl.hostname)) {
      return redirectUrl.origin;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return null;
}

function isUrlOnOrigin(url: string, targetOrigin: string | null): boolean {
  if (targetOrigin === null) return false;
  try {
    return new URL(url).origin === targetOrigin;
  } catch {
    return false;
  }
}

export function isOriginAllowed(
  url: string,
  allowedAuthOrigins: ReadonlyArray<string>,
  allowLoopbackHttpForTest = false,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }

  const isHttps = parsed.protocol === "https:";
  const isAllowedLoopbackHttp =
    allowLoopbackHttpForTest && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isAllowedLoopbackHttp) {
    return false;
  }

  for (const rawAllowed of allowedAuthOrigins) {
    let allowedParsed: URL;
    try {
      allowedParsed = new URL(rawAllowed.trim());
    } catch {
      continue;
    }
    const allowedIsHttps = allowedParsed.protocol === "https:";
    const allowedIsLoopbackHttp =
      allowLoopbackHttpForTest &&
      allowedParsed.protocol === "http:" &&
      isLoopbackHost(allowedParsed.hostname);
    if (!allowedIsHttps && !allowedIsLoopbackHttp) {
      continue;
    }
    if (allowedParsed.origin === parsed.origin) {
      return true;
    }
  }

  return false;
}

export function base64UrlToBase64(input: string): string {
  const normalized = input.trim().replaceAll("-", "+").replaceAll("_", "/");
  const remainder = normalized.length % 4;
  if (remainder === 0) return normalized;
  return normalized + "=".repeat(4 - remainder);
}

function extractAllowedHosts(
  allowedAuthOrigins: ReadonlyArray<string>,
  allowLoopbackHttpForTest: boolean,
): ReadonlyArray<string> {
  const hosts = new Set<string>();
  for (const rawAllowed of allowedAuthOrigins) {
    try {
      const parsed = new URL(rawAllowed.trim());
      if (
        parsed.protocol === "https:" ||
        (allowLoopbackHttpForTest && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
      ) {
        hosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Ignore invalid origin entries.
    }
  }
  return Array.from(hosts);
}

function formatBlockedOriginSummary(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin;
  } catch {
    return "unlisted-origin";
  }
}

function formatSafeLocation(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

async function readSafePageHeading(page: Page): Promise<string | null> {
  if (typeof page.evaluate !== "function") return null;
  try {
    const heading = await page.evaluate(() => {
      const doc = (
        globalThis as {
          readonly document?: {
            readonly querySelectorAll?: (selector: string) => Iterable<{
              readonly textContent?: string | null;
              readonly offsetParent?: unknown;
            }>;
          };
          readonly getComputedStyle?: (el: unknown) => {
            readonly display?: string;
            readonly visibility?: string;
          };
        }
      ).document;
      if (typeof doc?.querySelectorAll !== "function") return null;
      const getStyle = (
        globalThis as {
          readonly getComputedStyle?: (el: unknown) => {
            readonly display?: string;
            readonly visibility?: string;
          };
        }
      ).getComputedStyle;
      for (const el of doc.querySelectorAll("h1, h2")) {
        const style = typeof getStyle === "function" ? getStyle(el) : null;
        if (style?.display === "none" || style?.visibility === "hidden") continue;
        if ("offsetParent" in el && el.offsetParent === null) continue;
        const text = el.textContent?.trim();
        if (text && text.length > 0) return text.slice(0, 80);
      }
      return null;
    });
    return typeof heading === "string" && heading.length > 0 ? heading : null;
  } catch {
    return null;
  }
}

async function isLocatorDisabled(locator: Locator): Promise<boolean> {
  if (typeof locator.isDisabled !== "function") return false;
  try {
    return await locator.isDisabled({ timeout: 250 });
  } catch {
    return false;
  }
}

async function findFirstVisibleLocator(
  page: Page,
  selectors: ReadonlyArray<string>,
): Promise<Locator | null> {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if ((await locator.count()) > 0 && (await locator.isVisible())) {
        if (await isLocatorDisabled(locator)) continue;
        return locator;
      }
    } catch {
      // Ignore detached or invalid selector checks.
    }
  }
  return null;
}

async function selectFirstVisibleRadio(
  page: Page,
  selectors: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<boolean> {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if ((await locator.count()) === 0) continue;
      if (await isLocatorDisabled(locator)) continue;
      if (selector.startsWith("input") && typeof locator.check === "function") {
        await locator.check({ force: true, timeout: timeoutMs });
        return true;
      }
      if (!(await locator.isVisible())) continue;
      await locator.click({ force: true, timeout: timeoutMs });
      return true;
    } catch {
      // Try next selector.
    }
  }
  return false;
}

async function clickFirstVisible(
  page: Page,
  selectors: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<boolean> {
  const target = await findFirstVisibleLocator(page, selectors);
  if (target === null) return false;
  await target.click({ timeout: timeoutMs });
  return true;
}

function safeGenerateTotpWindow(secret: string): ReadonlyArray<string> {
  try {
    return generateTotpWindow(secret);
  } catch {
    return [];
  }
}

export const makeVaultWebAuthnRunner = Effect.fn("VaultWebAuthnRunner.make")(function* (
  options: VaultWebAuthnRunnerOptions = {},
) {
  const vault = yield* VaultService;
  const browserProvider = yield* HeadlessBrowserContextProvider;
  const allowLoopbackHttpForTest = options.allowLoopbackHttpForTest === true;
  const profileSemaphores = new Map<VaultCliProfileId, Semaphore.Semaphore>();

  const getProfileSemaphore = Effect.fn("VaultWebAuthnRunner.getProfileSemaphore")(function* (
    profileId: VaultCliProfileId,
  ) {
    const existing = profileSemaphores.get(profileId);
    if (existing !== undefined) {
      return existing;
    }
    const created = yield* Semaphore.make(1);
    const raced = profileSemaphores.get(profileId);
    if (raced !== undefined) {
      return raced;
    }
    profileSemaphores.set(profileId, created);
    return created;
  });

  const runAutoLoginUnlocked = Effect.fn("VaultWebAuthnRunner.runAutoLoginUnlocked")(function* (
    input: VaultWebAuthnRunInput,
  ) {
    const { challenge } = input;
    const threadId = challenge.threadId ?? undefined;
    const adapter: IdpAdapter = resolveIdpAdapter(challenge.provider, input.idpAdapter);
    const allowedAuthOrigins = expandTrustedAuthOrigins(input.allowedAuthOrigins, adapter.id);
    const stepTimeoutMs = options.stepTimeoutMs ?? adapter.stepTimeoutMs;
    const idleStepTimeoutMs =
      options.idleStepTimeoutMs ?? Math.min(stepTimeoutMs, DEFAULT_IDLE_STEP_TIMEOUT_MS);
    const idlePollDelayMs = Math.min(
      DEFAULT_IDLE_POLL_DELAY_MS,
      Math.max(25, Math.floor(idleStepTimeoutMs / 5)),
    );
    const totalTimeoutMs = options.totalTimeoutMs ?? adapter.totalTimeoutMs;

    if (challenge.verificationUrl === null || challenge.verificationUrl.trim().length === 0) {
      return yield* new VaultOperationError({
        code: "invalid_request",
        detail: "SSO challenge has no verification URL to open.",
      });
    }

    const verificationUrl = challenge.verificationUrl.trim();
    const loopbackCallbackOrigin = extractLoopbackRedirectOrigin(verificationUrl);
    const isNavigationOriginAllowed = (url: string): boolean =>
      isOriginAllowed(url, allowedAuthOrigins, allowLoopbackHttpForTest) ||
      isUrlOnOrigin(url, loopbackCallbackOrigin);

    if (!isOriginAllowed(verificationUrl, allowedAuthOrigins, allowLoopbackHttpForTest)) {
      const blockedOrigin = formatBlockedOriginSummary(verificationUrl);
      yield* vault.recordSsoAuditInternal({
        actor: "user",
        ...(threadId !== undefined ? { threadId } : {}),
        action: "sso.origin_blocked",
        targetName: challenge.profileName,
        scope: challenge.scope,
        outcome: "denied",
        detail: `Blocked initial SSO verification URL on unlisted origin ${blockedOrigin}.`,
      });
      return yield* new VaultOperationError({
        code: "origin_not_allowed",
        detail: `Verification URL origin (${blockedOrigin}) is not in the profile's allowedAuthOrigins.`,
      });
    }

    const material = yield* vault.resolveWebAuthMaterialInternal(challenge.profileId);
    const dynamicSecrets: Array<ScrubTarget | string> = [];
    const addDynamicSecret = (name: string, value: string | null | undefined): void => {
      if (value !== null && value !== undefined && value.length >= 4) {
        dynamicSecrets.push({ name, value });
      }
    };

    addDynamicSecret("WEB_PASSWORD", material.webCredential?.password);
    addDynamicSecret("TOTP_SECRET", material.webCredential?.totpSecret);
    if (material.webCredential?.totpSecret) {
      for (const code of safeGenerateTotpWindow(material.webCredential.totpSecret)) {
        addDynamicSecret("TOTP_CODE", code);
      }
    }
    for (const passkey of material.passkeys) {
      addDynamicSecret("PASSKEY_PRIVATE_KEY", passkey.privateKeyPkcs8B64);
    }

    const scrubMessage = (raw: string): string => scrubSensitiveMaterial(raw, dynamicSecrets).text;

    const lease: EphemeralHeadlessBrowserLease = yield* browserProvider
      .acquireEphemeralContext()
      .pipe(
        Effect.mapError(
          (err) =>
            new VaultOperationError({
              code: "execution_failed",
              detail: scrubMessage(err.detail),
            }),
        ),
      );

    const { page, cdp } = lease;
    const authenticatorIds: Array<string> = [];
    const injectedPasskeys: Array<InjectedPasskeyTracker> = [];
    let blockedOriginUrl: string | null = null;

    const failOriginBlocked = Effect.fn("VaultWebAuthnRunner.failOriginBlocked")(function* (
      blockedUrl: string,
    ) {
      const originSummary = formatBlockedOriginSummary(blockedUrl);
      const detail = scrubMessage(
        `Blocked navigation to unlisted or non-HTTPS origin (${originSummary}).`,
      );
      yield* vault.recordSsoAuditInternal({
        actor: "user",
        ...(threadId !== undefined ? { threadId } : {}),
        action: "sso.origin_blocked",
        targetName: challenge.profileName,
        scope: challenge.scope,
        outcome: "denied",
        detail,
      });
      return yield* new VaultOperationError({
        code: "origin_not_allowed",
        detail,
      });
    });

    const persistUpdatedSignCounters = Effect.fn("VaultWebAuthnRunner.persistUpdatedSignCounters")(
      function* () {
        if (authenticatorIds.length === 0 || injectedPasskeys.length === 0) {
          return 0;
        }
        const allCredentials: Array<{
          readonly credentialId: string;
          readonly rpId?: string;
          readonly signCount: number;
        }> = [];
        for (const currentAuthId of authenticatorIds) {
          const credentialsResult = yield* Effect.tryPromise({
            try: () => cdp.send("WebAuthn.getCredentials", { authenticatorId: currentAuthId }),
            catch: () =>
              new VaultOperationError({
                code: "execution_failed",
                detail: "WebAuthn.getCredentials failed",
              }),
          }).pipe(Effect.orElseSucceed(() => null));
          if (credentialsResult !== null) {
            allCredentials.push(...credentialsResult.credentials);
          }
        }

        if (allCredentials.length === 0) {
          return 0;
        }

        let updatedCount = 0;
        for (const cred of allCredentials) {
          const matched = injectedPasskeys.find(
            (entry) =>
              entry.credentialIdB64 === cred.credentialId &&
              (cred.rpId === undefined || cred.rpId.toLowerCase() === entry.rpId.toLowerCase()),
          );
          if (matched === undefined || cred.signCount <= matched.lastPersistedSignCounter) {
            continue;
          }
          yield* vault.updatePasskeySignCounterInternal(
            { id: matched.id, signCounter: cred.signCount },
            { actor: "user", ...(threadId !== undefined ? { threadId } : {}) },
          );
          matched.lastPersistedSignCounter = cred.signCount;
          yield* vault.recordSsoAuditInternal({
            actor: "user",
            ...(threadId !== undefined ? { threadId } : {}),
            action: "passkey.use",
            targetName: challenge.profileName,
            scope: challenge.scope,
            outcome: "allowed",
            detail: `Used passkey ${matched.id} for rpId ${matched.rpId} (signCount ${cred.signCount}).`,
          });
          updatedCount += 1;
        }
        return updatedCount;
      },
    );

    const executeInsideContext = Effect.gen(function* () {
      // Install main-frame navigation/redirect origin allowlist guard before any request.
      yield* Effect.tryPromise({
        try: () =>
          page.route("**/*", async (route: Route) => {
            const request = route.request();
            if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
              const targetUrl = request.url();
              if (!isNavigationOriginAllowed(targetUrl)) {
                blockedOriginUrl = targetUrl;
                await route.abort("blockedbyclient");
                return;
              }
            }
            await route.continue();
          }),
        catch: (cause) =>
          new VaultOperationError({
            code: "execution_failed",
            detail: scrubMessage(
              `Failed to install origin allowlist guard: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
          }),
      });

      // Initial navigation to verificationUrl (before injecting WebAuthn passkeys).
      const initialNavError = yield* Effect.tryPromise({
        try: async () => {
          await page.goto(verificationUrl, {
            waitUntil: "domcontentloaded",
            timeout: stepTimeoutMs,
          });
          return null as VaultOperationError | null;
        },
        catch: (cause) =>
          new VaultOperationError({
            code: "execution_failed",
            detail: scrubMessage(
              `Failed to load SSO verification page: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
          }),
      }).pipe(Effect.catch((err) => Effect.succeed<VaultOperationError | null>(err)));

      if (blockedOriginUrl !== null) {
        return yield* failOriginBlocked(blockedOriginUrl);
      }
      if (initialNavError !== null) {
        return yield* initialNavError;
      }

      const landedUrl = page.url();
      if (!isNavigationOriginAllowed(landedUrl)) {
        return yield* failOriginBlocked(landedUrl);
      }

      // Set up CDP Virtual Authenticator and inject matching passkeys only after initial URL is verified.
      const allowedHosts = extractAllowedHosts(allowedAuthOrigins, allowLoopbackHttpForTest);
      const matchingPasskeys = material.passkeys.filter((passkey) =>
        allowedHosts.some((host) => adapter.matchesRpId(passkey.rpId, host)),
      );

      if (matchingPasskeys.length > 0) {
        yield* Effect.tryPromise({
          try: async () => {
            await cdp.send("WebAuthn.enable", { enableUI: false });
            for (const transport of ["internal", "usb"] as const) {
              const added = await cdp.send("WebAuthn.addVirtualAuthenticator", {
                options: {
                  protocol: "ctap2",
                  transport,
                  hasResidentKey: true,
                  hasUserVerification: true,
                  isUserVerified: true,
                  automaticPresenceSimulation: true,
                },
              });
              if (!authenticatorIds.includes(added.authenticatorId)) {
                authenticatorIds.push(added.authenticatorId);
              }
            }
            for (const passkey of matchingPasskeys) {
              const credentialIdB64 = base64UrlToBase64(passkey.credentialIdB64Url);
              const userHandleB64 =
                passkey.userHandleB64Url !== undefined
                  ? base64UrlToBase64(passkey.userHandleB64Url)
                  : undefined;
              for (const currentAuthId of authenticatorIds) {
                await cdp.send("WebAuthn.addCredential", {
                  authenticatorId: currentAuthId,
                  credential: {
                    credentialId: credentialIdB64,
                    isResidentCredential: true,
                    rpId: passkey.rpId,
                    privateKey: passkey.privateKeyPkcs8B64,
                    ...(userHandleB64 !== undefined ? { userHandle: userHandleB64 } : {}),
                    signCount: passkey.signCounter,
                  },
                });
              }
              injectedPasskeys.push({
                id: passkey.id,
                rpId: passkey.rpId,
                credentialIdB64,
                lastPersistedSignCounter: passkey.signCounter,
              });
            }
          },
          catch: (cause) =>
            new VaultOperationError({
              code: "execution_failed",
              detail: scrubMessage(
                `Failed to initialize CDP WebAuthn virtual authenticator: ${cause instanceof Error ? cause.message : String(cause)}`,
              ),
            }),
        });
      }

      const deadlineMs = DateTime.toEpochMillis(DateTime.nowUnsafe()) + totalTimeoutMs;
      let actionCount = 0;
      let idleStartedAtMs: number | null = null;
      let lastObservedUrl = landedUrl;
      let lastStepSignature = "";
      let repeatedStepCount = 0;
      let submittedUsername = false;
      let submittedPassword = false;
      let submittedTotp = false;
      let switchedMfaMethod = false;
      let dismissedCookieBanner = false;

      while (actionCount < MAX_STEP_ITERATIONS) {
        if (blockedOriginUrl !== null) {
          return yield* failOriginBlocked(blockedOriginUrl);
        }

        const currentUrl = page.url();
        if (currentUrl !== "about:blank" && !isNavigationOriginAllowed(currentUrl)) {
          return yield* failOriginBlocked(currentUrl);
        }

        // OAuth PKCE loopback callback (e.g. AWS CLI v2 http://127.0.0.1:<port>/oauth/callback):
        // once the IdP redirects to the local CLI callback, wait briefly for the CLI to consume it.
        if (isUrlOnOrigin(currentUrl, loopbackCallbackOrigin)) {
          yield* Effect.sleep(Duration.millis(500));
          const updatedPasskeyCount = yield* persistUpdatedSignCounters();
          return {
            outcome: "approved",
            updatedPasskeyCount,
          } satisfies VaultWebAuthnRunResult;
        }

        const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
        if (nowMs > deadlineMs) {
          return {
            outcome: "failed",
            detail: scrubMessage(
              `SSO auto-login timed out after ${Math.round(totalTimeoutMs / 1000)}s.`,
            ),
          } satisfies VaultWebAuthnRunResult;
        }

        const captchaOrMfa = yield* Effect.tryPromise({
          try: () => detectCaptchaOrUnfamiliarMfa(page, adapter),
          catch: () =>
            new VaultOperationError({ code: "execution_failed", detail: "captcha check failed" }),
        }).pipe(Effect.orElseSucceed(() => null));

        if (captchaOrMfa !== null) {
          const detail = scrubMessage(captchaOrMfa.detail);
          yield* vault.recordSsoAuditInternal({
            actor: "user",
            ...(threadId !== undefined ? { threadId } : {}),
            action: "sso.captcha_fallback",
            targetName: challenge.profileName,
            scope: challenge.scope,
            outcome: "denied",
            detail,
          });
          return {
            outcome: "captcha_fallback",
            detail,
          } satisfies VaultWebAuthnRunResult;
        }

        const succeeded = yield* Effect.tryPromise({
          try: () => detectIdpSuccess(page, adapter),
          catch: () =>
            new VaultOperationError({ code: "execution_failed", detail: "success check failed" }),
        }).pipe(Effect.orElseSucceed(() => false));

        if (succeeded) {
          const updatedPasskeyCount = yield* persistUpdatedSignCounters();
          return {
            outcome: "approved",
            updatedPasskeyCount,
          } satisfies VaultWebAuthnRunResult;
        }

        // Execute one matching interactive step on the current page.
        const stepAction = yield* Effect.tryPromise({
          try: async (): Promise<string | null> => {
            // 0. Dismiss AWS cookie consent modal if covering the page
            if (adapter.id === "aws_sso" && !dismissedCookieBanner) {
              if (await clickFirstVisible(page, AWS_COOKIE_DECLINE_SELECTORS, stepTimeoutMs)) {
                dismissedCookieBanner = true;
                return `cookie_banner:${currentUrl}`;
              }
            }

            // 1. Device code step
            if (challenge.userCode !== null && challenge.userCode.length > 0) {
              const codeInput = await findFirstVisibleLocator(
                page,
                adapter.selectors.deviceCodeInput,
              );
              if (codeInput !== null) {
                await codeInput.fill(challenge.userCode, { timeout: stepTimeoutMs });
                await clickFirstVisible(page, adapter.selectors.deviceCodeSubmit, stepTimeoutMs);
                return `device_code:${currentUrl}`;
              }
            }

            // 2. Username / Password / TOTP steps (gated on webCredential's own allowedAuthOrigins)
            const webCredentialOriginAllowed =
              material.webCredential !== null &&
              isOriginAllowed(
                currentUrl,
                expandTrustedAuthOrigins(material.webCredential.allowedAuthOrigins, adapter.id),
                allowLoopbackHttpForTest,
              );

            if (webCredentialOriginAllowed) {
              const passwordInput =
                !submittedPassword &&
                material.webCredential?.password !== null &&
                material.webCredential?.password !== undefined
                  ? await findFirstVisibleLocator(page, adapter.selectors.passwordInput)
                  : null;
              const usernameInput =
                !submittedUsername && material.webCredential?.username !== undefined
                  ? await findFirstVisibleLocator(page, adapter.selectors.usernameInput)
                  : null;

              if (usernameInput !== null && passwordInput !== null) {
                await usernameInput.fill(material.webCredential!.username, {
                  timeout: stepTimeoutMs,
                });
                await passwordInput.fill(material.webCredential!.password!, {
                  timeout: stepTimeoutMs,
                });
                const clicked = await clickFirstVisible(
                  page,
                  adapter.selectors.passwordSubmit,
                  stepTimeoutMs,
                );
                if (!clicked) return null;
                submittedUsername = true;
                submittedPassword = true;
                return `username_password:${currentUrl}`;
              }

              if (passwordInput !== null) {
                await passwordInput.fill(material.webCredential!.password!, {
                  timeout: stepTimeoutMs,
                });
                const clicked = await clickFirstVisible(
                  page,
                  adapter.selectors.passwordSubmit,
                  stepTimeoutMs,
                );
                if (!clicked) return null;
                submittedPassword = true;
                return `password:${currentUrl}`;
              }

              if (usernameInput !== null) {
                await usernameInput.fill(material.webCredential!.username, {
                  timeout: stepTimeoutMs,
                });
                const clicked = await clickFirstVisible(
                  page,
                  adapter.selectors.usernameSubmit,
                  stepTimeoutMs,
                );
                if (!clicked) return null;
                submittedUsername = true;
                return `username:${currentUrl}`;
              }

              // 3. TOTP step
              if (
                !submittedTotp &&
                (adapter.id !== "aws_sso" ||
                  submittedPassword ||
                  !material.webCredential?.password) &&
                material.webCredential?.totpSecret !== null &&
                material.webCredential?.totpSecret !== undefined
              ) {
                const totpInput = await findFirstVisibleLocator(page, adapter.selectors.totpInput);
                if (totpInput !== null) {
                  const totpSecret = material.webCredential.totpSecret;
                  for (const code of generateTotpWindow(totpSecret)) {
                    addDynamicSecret("TOTP_CODE", code);
                  }
                  const activeCode = generateTotp(totpSecret);
                  addDynamicSecret("TOTP_CODE", activeCode);
                  await totpInput.fill(activeCode, { timeout: stepTimeoutMs });
                  const clicked = await clickFirstVisible(
                    page,
                    adapter.selectors.totpSubmit,
                    stepTimeoutMs,
                  );
                  if (!clicked) return null;
                  submittedTotp = true;
                  return `totp:${currentUrl}`;
                }
              }

              // 3b. AWS IAM Identity Center MFA method picker / switcher
              if (adapter.id === "aws_sso" && submittedPassword) {
                if (injectedPasskeys.length > 0) {
                  const pickedPasskey = await selectFirstVisibleRadio(
                    page,
                    AWS_PASSKEY_RADIO_SELECTORS,
                    stepTimeoutMs,
                  );
                  if (pickedPasskey) {
                    await clickFirstVisible(
                      page,
                      [
                        'button[data-testid="test-next-button"]',
                        'button:has-text("Next")',
                        ...adapter.selectors.totpSubmit,
                      ],
                      stepTimeoutMs,
                    );
                    return `aws_mfa_passkey_radio:${currentUrl}`;
                  }
                }
                if (
                  !submittedTotp &&
                  material.webCredential?.totpSecret !== null &&
                  material.webCredential?.totpSecret !== undefined
                ) {
                  const pickedTotp = await selectFirstVisibleRadio(
                    page,
                    AWS_TOTP_RADIO_SELECTORS,
                    stepTimeoutMs,
                  );
                  if (pickedTotp) {
                    await clickFirstVisible(
                      page,
                      [
                        'button[data-testid="test-next-button"]',
                        'button:has-text("Next")',
                        ...adapter.selectors.totpSubmit,
                      ],
                      stepTimeoutMs,
                    );
                    return `aws_mfa_totp_radio:${currentUrl}`;
                  }
                  if (
                    !switchedMfaMethod &&
                    (await clickFirstVisible(page, AWS_MFA_SWITCHER_SELECTORS, stepTimeoutMs))
                  ) {
                    switchedMfaMethod = true;
                    return `aws_mfa_switch:${currentUrl}`;
                  }
                }
              }
            }

            // 4. Passkey / WebAuthn trigger step
            if (injectedPasskeys.length > 0) {
              const passkeyBtn = await findFirstVisibleLocator(
                page,
                adapter.selectors.passkeyTrigger,
              );
              if (passkeyBtn !== null) {
                await passkeyBtn.click({ timeout: stepTimeoutMs });
                return `passkey:${currentUrl}`;
              }
            }

            // 5. Final Allow / Confirm button
            const allowBtn = await findFirstVisibleLocator(
              page,
              adapter.selectors.confirmAllowButton,
            );
            if (allowBtn !== null) {
              await allowBtn.click({ timeout: stepTimeoutMs });
              return `confirm_allow:${currentUrl}`;
            }

            return null;
          },
          catch: (cause) =>
            new VaultOperationError({
              code: "execution_failed",
              detail: scrubMessage(
                `SSO auto-login step failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              ),
            }),
        }).pipe(
          Effect.catch((err) => {
            if (blockedOriginUrl !== null) {
              return failOriginBlocked(blockedOriginUrl);
            }
            return Effect.fail(err);
          }),
        );

        if (blockedOriginUrl !== null) {
          return yield* failOriginBlocked(blockedOriginUrl);
        }

        if (stepAction === null) {
          if (currentUrl !== lastObservedUrl) {
            lastObservedUrl = currentUrl;
            idleStartedAtMs = nowMs;
          } else if (idleStartedAtMs === null) {
            idleStartedAtMs = nowMs;
          }

          if (nowMs - idleStartedAtMs >= idleStepTimeoutMs) {
            const safeLocation = formatSafeLocation(currentUrl);
            const heading = yield* Effect.promise(() => readSafePageHeading(page));
            const locationHint =
              safeLocation !== null
                ? ` at ${safeLocation}${heading !== null ? ` ("${heading}")` : ""}`
                : "";
            return {
              outcome: "failed",
              detail: scrubMessage(
                `Unrecognized ${adapter.displayName} sign-in step${locationHint}. Use Open in Browser to finish sign-in.`,
              ),
            } satisfies VaultWebAuthnRunResult;
          }
          yield* Effect.sleep(Duration.millis(idlePollDelayMs));
          continue;
        }

        idleStartedAtMs = null;
        lastObservedUrl = currentUrl;
        actionCount += 1;
        if (stepAction === lastStepSignature) {
          repeatedStepCount += 1;
          if (repeatedStepCount >= 2) {
            return {
              outcome: "failed",
              detail: scrubMessage(
                `SSO auto-login did not advance past step (${stepAction.split(":")[0]}). Use Open in Browser to finish sign-in.`,
              ),
            } satisfies VaultWebAuthnRunResult;
          }
        } else {
          lastStepSignature = stepAction;
          repeatedStepCount = 0;
        }

        // Allow short settle window for form submissions / redirects.
        yield* Effect.sleep(Duration.millis(idlePollDelayMs));
      }

      return {
        outcome: "failed",
        detail: scrubMessage(
          `SSO auto-login exceeded maximum step budget for ${adapter.displayName}.`,
        ),
      } satisfies VaultWebAuthnRunResult;
    });

    return yield* executeInsideContext.pipe(
      Effect.ensuring(
        persistUpdatedSignCounters().pipe(
          Effect.ignore,
          Effect.andThen(Effect.promise(() => lease.close()).pipe(Effect.ignore)),
        ),
      ),
    );
  });

  const runAutoLogin = Effect.fn("VaultWebAuthnRunner.runAutoLogin")(function* (
    input: VaultWebAuthnRunInput,
  ) {
    const semaphore = yield* getProfileSemaphore(input.challenge.profileId);
    return yield* semaphore.withPermit(runAutoLoginUnlocked(input));
  });

  return VaultWebAuthnRunner.of({
    runAutoLogin,
  });
});

export const layer = Layer.effect(VaultWebAuthnRunner, makeVaultWebAuthnRunner());

export const layerWithOptions = (options: VaultWebAuthnRunnerOptions) =>
  Layer.effect(VaultWebAuthnRunner, makeVaultWebAuthnRunner(options));

export const layerAutoLogin = Layer.effect(
  VaultSsoAutoLoginService,
  Effect.gen(function* () {
    const runner = yield* VaultWebAuthnRunner;
    return VaultSsoAutoLoginService.of({
      execute: (input): Effect.Effect<VaultSsoAutoLoginOutcome, VaultOperationError> =>
        runner.runAutoLogin(input).pipe(
          Effect.map((result): VaultSsoAutoLoginOutcome => {
            if (result.outcome === "approved") {
              return { status: "approved" };
            }
            if (result.outcome === "captcha_fallback") {
              return { status: "captcha_fallback", detail: result.detail };
            }
            return { status: "failed", detail: result.detail };
          }),
        ),
    });
  }),
);
