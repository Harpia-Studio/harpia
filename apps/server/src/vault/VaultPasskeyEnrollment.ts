// oxlint-disable effecttsgo/node-builtin-import -- P-256 test fixture keypair generation and registration session IDs use node:crypto.
import * as NodeCrypto from "node:crypto";
import {
  type VaultCancelPasskeyRegistrationInput,
  VaultOperationError,
  type VaultPasskeyMetadata,
  VaultPasskeyRegistrationId,
  type VaultPasskeyRegistrationSession,
  type VaultStartPasskeyRegistrationInput,
} from "@harpia/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { CDPSession, Page, Route } from "playwright-core";
import { getPublicSuffix } from "tldts";

import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { scrubSensitiveMaterial, type ScrubTarget } from "./VaultScrubber.ts";
import { VaultService, type VaultActorContext } from "./VaultService.ts";
import { expandTrustedAuthOrigins, isUrlAllowedByOrigins } from "./VaultSsoParsers.ts";
import { generateTotp, generateTotpWindow } from "./VaultTotp.ts";

const DEFAULT_REGISTRATION_TIMEOUT_MS = 35_000;
const DEFAULT_STEP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const MAX_RETAINED_SESSIONS = 100;

const CAPTCHA_SELECTORS = [
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="arkoselabs"]',
  ".g-recaptcha",
  ".h-captcha",
  ".cf-turnstile",
  "#aws-waf-captcha",
  "[data-sitekey]",
] as const;

const USERNAME_SELECTORS = [
  "input#awsui-input-0",
  'input[autocomplete="username"]',
  'input[type="email"]',
  'input[name="login"]',
  'input[name*="user" i]',
] as const;

const PASSWORD_SELECTORS = [
  'input[autocomplete="current-password"]',
  'input[type="password"]',
] as const;

const TOTP_SELECTORS = [
  'input[autocomplete="one-time-code"]',
  'input[name*="totp" i]',
  'input[name*="otp" i]',
  'input[name*="mfa" i]',
  'input[inputmode="numeric"]',
  'input[id^="awsui-input-"][type="text"]',
  'input[id^="awsui-input-"][type="tel"]',
  'input[id^="awsui-input-"][type="number"]',
] as const;

const SUBMIT_SELECTORS = [
  'button[data-testid="test-primary-button"]',
  "button#next_button",
  "button#signin_button",
  "button#mfa_submit",
  'button[type="submit"]',
  'input[type="submit"]',
] as const;

function formatSafeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "(invalid-url)";
  }
}

function formatSafeLocation(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "(invalid-url)";
  }
}

async function tryClickFirstVisible(
  page: Page,
  selectors: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<boolean> {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      const visible = await locator.isVisible({ timeout: Math.min(timeoutMs, 1000) });
      if (visible) {
        await locator.click({ timeout: timeoutMs });
        return true;
      }
    } catch {
      // Try next selector.
    }
  }
  return false;
}

async function tryWaitForHostSuffix(
  page: Page,
  hostSuffix: string,
  timeoutMs: number,
): Promise<boolean> {
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / 250));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const current = new URL(page.url());
      if (current.hostname.toLowerCase().endsWith(hostSuffix)) {
        return true;
      }
    } catch {
      // Keep polling.
    }
    if (attempt + 1 < maxAttempts && typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(250);
    }
  }
  return false;
}

async function tryWaitForAnySelector(
  page: Page,
  selectors: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<boolean> {
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / 250));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    for (const selector of selectors) {
      try {
        const visible = await page.locator(selector).first().isVisible({ timeout: 200 });
        if (visible) return true;
      } catch {
        // Keep polling.
      }
    }
    if (attempt + 1 < maxAttempts && typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(250);
    }
  }
  return false;
}

const isVaultOperationError = Schema.is(VaultOperationError);

interface CdpWebAuthnCredential {
  readonly credentialId: string;
  readonly isResidentCredential?: boolean;
  readonly rpId?: string;
  readonly privateKey?: string;
  readonly userHandle?: string;
  readonly signCount?: number;
}

interface ActiveRegistrationState {
  session: VaultPasskeyRegistrationSession;
  cancelled: boolean;
  cancelSignal: Deferred.Deferred<void>;
  closeLease: (() => Promise<void>) | null;
}

export interface VaultPasskeyEnrollmentOptions {
  readonly registrationTimeoutMs?: number | undefined;
  readonly stepTimeoutMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
}

export interface TestFixtureP256Keypair {
  readonly credentialIdB64Url: string;
  readonly privateKeyPkcs8B64: string;
  readonly publicKeySpkiB64: string;
}

/**
 * Test and fixture helper only. Never expose local keypair generation to production
 * passkey enrollment flows because real IdPs only trust public keys attested during
 * an interactive WebAuthn registration ceremony.
 */
export function generateTestFixtureP256Keypair(): TestFixtureP256Keypair {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const privateDer = privateKey.export({ type: "pkcs8", format: "der" });
  const publicDer = publicKey.export({ type: "spki", format: "der" });
  return {
    credentialIdB64Url: NodeCrypto.randomBytes(32).toString("base64url"),
    privateKeyPkcs8B64: Buffer.from(privateDer).toString("base64"),
    publicKeySpkiB64: Buffer.from(publicDer).toString("base64"),
  };
}

// WebAuthn rejects public suffix RP IDs, including private registries such as github.io.
export function isPublicSuffixRpId(rpId: string): boolean {
  const normalized = rpId.trim().toLowerCase().replace(/\.$/, "");
  if (normalized.length === 0) return true;
  if (normalized === "localhost") return false;
  const suffix = getPublicSuffix(normalized, { allowPrivateDomains: true });
  if (suffix === null) return true;
  return suffix === normalized;
}

function hostMatchesRpId(host: string, rpId: string): boolean {
  const normalizedHost = host.trim().toLowerCase().replace(/\.$/, "");
  const normalizedRpId = rpId.trim().toLowerCase().replace(/\.$/, "");
  return normalizedHost === normalizedRpId || normalizedHost.endsWith(`.${normalizedRpId}`);
}

export function validatePasskeyRpId(
  rpId: string,
  allowedAuthOrigins: ReadonlyArray<string>,
  activeUrl?: string,
): { readonly ok: true; readonly rpId: string } | { readonly ok: false; readonly detail: string } {
  const normalized = rpId.trim().toLowerCase().replace(/\.$/, "");
  if (
    normalized.length === 0 ||
    /[\s/:@?#]/.test(normalized) ||
    normalized.startsWith(".") ||
    normalized.includes("..")
  ) {
    return { ok: false, detail: `Invalid WebAuthn RP ID '${rpId}'.` };
  }
  if (isPublicSuffixRpId(normalized)) {
    return {
      ok: false,
      detail: `WebAuthn RP ID '${normalized}' is a public suffix and cannot be registered.`,
    };
  }

  if (activeUrl !== undefined) {
    let activeHost: string;
    try {
      activeHost = new URL(activeUrl).hostname.toLowerCase();
    } catch {
      return { ok: false, detail: "Registration page URL is invalid." };
    }
    if (!hostMatchesRpId(activeHost, normalized)) {
      return {
        ok: false,
        detail: `WebAuthn RP ID '${normalized}' does not match registration origin host '${activeHost}'.`,
      };
    }
  }

  let matchedAllowedOrigin = false;
  for (const origin of allowedAuthOrigins) {
    try {
      const parsed = new URL(origin.trim());
      if (parsed.protocol === "https:" && hostMatchesRpId(parsed.hostname, normalized)) {
        matchedAllowedOrigin = true;
        break;
      }
    } catch {
      continue;
    }
  }
  if (!matchedAllowedOrigin) {
    return {
      ok: false,
      detail: `WebAuthn RP ID '${normalized}' does not match any allowed auth origin for this profile.`,
    };
  }

  return { ok: true, rpId: normalized };
}

function base64ToBase64Url(value: string): string {
  return Buffer.from(value, "base64").toString("base64url");
}

function formatIsoFromMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function errorMessageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

function safeTotpWindow(totpSecret: string, nowMs: number): ReadonlyArray<string> {
  try {
    return generateTotpWindow(totpSecret, nowMs);
  } catch {
    return [];
  }
}

function scrubErrorDetail(
  detail: string,
  dynamicSecrets: ReadonlyArray<ScrubTarget | string>,
): string {
  return scrubSensitiveMaterial(detail, dynamicSecrets).text;
}

async function detectCaptchaOnPage(page: Page): Promise<boolean> {
  if (typeof page.evaluate !== "function") return false;
  try {
    return await page.evaluate((selectors: ReadonlyArray<string>) => {
      const doc = (
        globalThis as {
          readonly document?: { readonly querySelector?: (selector: string) => unknown };
        }
      ).document;
      if (typeof doc?.querySelector !== "function") return false;
      for (const selector of selectors) {
        if (doc.querySelector(selector) !== null) return true;
      }
      return false;
    }, CAPTCHA_SELECTORS);
  } catch {
    return false;
  }
}

async function tryFillFirstVisible(
  page: Page,
  selectors: ReadonlyArray<string>,
  value: string,
  timeoutMs: number,
): Promise<boolean> {
  if (typeof page.locator !== "function") return false;
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      const visible = await locator.isVisible({ timeout: Math.min(timeoutMs, 500) });
      if (!visible) continue;
      await locator.fill(value, { timeout: timeoutMs });
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

async function readVirtualCredentials(
  cdp: CDPSession,
  authenticatorId: string,
): Promise<ReadonlyArray<CdpWebAuthnCredential>> {
  const response = (await cdp.send("WebAuthn.getCredentials", {
    authenticatorId,
  })) as { readonly credentials?: ReadonlyArray<CdpWebAuthnCredential> };
  return Array.isArray(response.credentials) ? response.credentials : [];
}

export class VaultPasskeyEnrollment extends Context.Service<
  VaultPasskeyEnrollment,
  {
    readonly startPasskeyRegistration: (
      input: VaultStartPasskeyRegistrationInput,
      actorCtx?: VaultActorContext,
    ) => Effect.Effect<VaultPasskeyRegistrationSession, VaultOperationError>;
    readonly cancelPasskeyRegistration: (
      input: VaultCancelPasskeyRegistrationInput,
      actorCtx?: VaultActorContext,
    ) => Effect.Effect<void, VaultOperationError>;
    readonly getRegistrationSession: (
      id: VaultPasskeyRegistrationId,
    ) => Effect.Effect<VaultPasskeyRegistrationSession | null>;
    readonly listRegistrationSessions: () => Effect.Effect<
      ReadonlyArray<VaultPasskeyRegistrationSession>
    >;
  }
>()("harpia/vault/VaultPasskeyEnrollment") {}

const make = Effect.fn("VaultPasskeyEnrollment.make")(function* (
  options: VaultPasskeyEnrollmentOptions = {},
) {
  const vault = yield* VaultService;
  const browserProvider = yield* ServerBrowser.HeadlessBrowserContextProvider;

  const registrationTimeoutMs = options.registrationTimeoutMs ?? DEFAULT_REGISTRATION_TIMEOUT_MS;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const sessions = new Map<VaultPasskeyRegistrationId, ActiveRegistrationState>();

  const pruneOldSessions = () => {
    if (sessions.size <= MAX_RETAINED_SESSIONS) return;
    for (const [id, entry] of sessions) {
      if (sessions.size <= MAX_RETAINED_SESSIONS) break;
      if (
        entry.session.status === "completed" ||
        entry.session.status === "cancelled" ||
        entry.session.status === "failed"
      ) {
        sessions.delete(id);
      }
    }
  };

  const startPasskeyRegistration: VaultPasskeyEnrollment["Service"]["startPasskeyRegistration"] =
    Effect.fn("VaultPasskeyEnrollment.startPasskeyRegistration")(function* (
      input,
      actorCtx = { actor: "user" },
    ) {
      const resolved = yield* vault.resolveCliProfileForSso(
        { profileId: input.profileId },
        actorCtx,
      );
      const { profile } = resolved;
      const idpAdapter = profile.sso?.idpAdapter;
      const allowedAuthOrigins = expandTrustedAuthOrigins(resolved.allowedAuthOrigins, idpAdapter);
      const scopeLabel = `${profile.scope}${profile.scopeKey ? `:${profile.scopeKey}` : ""}`;

      if (!isUrlAllowedByOrigins(input.registrationUrl, allowedAuthOrigins)) {
        yield* vault.recordSsoAuditInternal({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "sso.origin_blocked",
          targetName: profile.name,
          scope: scopeLabel,
          outcome: "denied",
          detail: "Passkey registration URL is not an allowed HTTPS origin.",
        });
        return yield* new VaultOperationError({
          code: "origin_not_allowed",
          detail:
            "Passkey registration URL must be a valid https:// URL listed in the profile's allowed auth origins.",
        });
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const sessionId = VaultPasskeyRegistrationId.make(
        `vpr_${NodeCrypto.randomBytes(12).toString("hex")}`,
      );
      const cancelSignal = yield* Deferred.make<void>();
      const initialSession: VaultPasskeyRegistrationSession = {
        id: sessionId,
        profileId: input.profileId,
        registrationUrl: input.registrationUrl,
        status: "pending",
        createdAt: formatIsoFromMs(nowMs),
        expiresAt: formatIsoFromMs(nowMs + registrationTimeoutMs),
      };
      const active: ActiveRegistrationState = {
        session: initialSession,
        cancelled: false,
        cancelSignal,
        closeLease: null,
      };
      sessions.set(sessionId, active);
      pruneOldSessions();

      yield* vault.recordSsoAuditInternal({
        actor: actorCtx.actor,
        threadId: actorCtx.threadId,
        action: "passkey.register_start",
        targetName: profile.name,
        scope: scopeLabel,
        outcome: "allowed",
        detail: `session=${sessionId}`,
      });

      const dynamicSecrets: Array<ScrubTarget | string> = [];
      let lease: ServerBrowser.EphemeralHeadlessBrowserLease | null = null;
      let leaseClosed = false;
      let authenticatorId: string | null = null;
      let blockedOriginUrl: string | null = null;

      const closeLeaseIdempotent = async () => {
        if (leaseClosed || lease === null) return;
        leaseClosed = true;
        const currentLease = lease;
        const currentAuthId = authenticatorId;
        if (currentAuthId !== null) {
          try {
            await currentLease.cdp.send("WebAuthn.removeVirtualAuthenticator", {
              authenticatorId: currentAuthId,
            });
          } catch {
            // Best-effort cleanup during context teardown.
          }
        }
        try {
          await currentLease.close();
        } catch {
          // Teardown must not mask the primary result or error.
        }
      };

      const runCeremony = Effect.gen(function* () {
        const acquired = yield* browserProvider.acquireEphemeralContext().pipe(
          Effect.mapError(
            (cause) =>
              new VaultOperationError({
                code: "execution_failed",
                detail: scrubErrorDetail(
                  `Failed to launch headless browser for passkey registration: ${errorMessageOf(cause)}`,
                  dynamicSecrets,
                ),
              }),
          ),
        );
        lease = acquired;
        active.closeLease = closeLeaseIdempotent;

        if (active.cancelled) {
          active.session = { ...active.session, status: "cancelled" };
          return active.session;
        }

        const { page, cdp } = acquired;

        yield* Effect.tryPromise({
          try: async () => {
            await cdp.send("WebAuthn.enable", { enableUI: false });
            const added = (await cdp.send("WebAuthn.addVirtualAuthenticator", {
              options: {
                protocol: "ctap2",
                transport: "internal",
                hasResidentKey: true,
                hasUserVerification: true,
                isUserVerified: true,
                automaticPresenceSimulation: true,
              },
            })) as { readonly authenticatorId?: string };
            if (typeof added.authenticatorId !== "string" || added.authenticatorId.length === 0) {
              throw new Error("CDP did not return a virtual authenticatorId.");
            }
            authenticatorId = added.authenticatorId;
          },
          catch: (cause) =>
            new VaultOperationError({
              code: "execution_failed",
              detail: scrubErrorDetail(
                `Failed to initialize CDP virtual authenticator: ${errorMessageOf(cause)}`,
                dynamicSecrets,
              ),
            }),
        });

        if (typeof page.route === "function") {
          yield* Effect.tryPromise({
            try: () =>
              page.route("**/*", async (route: Route) => {
                const req = route.request();
                const reqUrl = req.url();
                const isMainFrame =
                  typeof req.frame !== "function" ||
                  typeof page.mainFrame !== "function" ||
                  req.frame() === page.mainFrame();
                if (
                  req.isNavigationRequest() &&
                  isMainFrame &&
                  !isUrlAllowedByOrigins(reqUrl, allowedAuthOrigins)
                ) {
                  blockedOriginUrl = reqUrl;
                  await route.abort("blockedbyclient");
                  return;
                }
                await route.continue();
              }),
            catch: (cause) =>
              new VaultOperationError({
                code: "execution_failed",
                detail: scrubErrorDetail(
                  `Failed to install origin navigation guard: ${errorMessageOf(cause)}`,
                  dynamicSecrets,
                ),
              }),
          });
        }

        const baselineCredentials = yield* Effect.tryPromise({
          try: () => readVirtualCredentials(cdp, authenticatorId!),
          catch: (cause) =>
            new VaultOperationError({
              code: "execution_failed",
              detail: scrubErrorDetail(
                `Failed to read initial virtual authenticator credentials: ${errorMessageOf(cause)}`,
                dynamicSecrets,
              ),
            }),
        });
        const seenCredentialIds = new Set(baselineCredentials.map((cred) => cred.credentialId));

        yield* Effect.tryPromise({
          try: () =>
            page.goto(input.registrationUrl, {
              waitUntil: "domcontentloaded",
              timeout: stepTimeoutMs,
            }),
          catch: (cause) => {
            if (blockedOriginUrl !== null) {
              return new VaultOperationError({
                code: "origin_not_allowed",
                detail: `Passkey registration redirected to an unallowed origin (${formatSafeOrigin(blockedOriginUrl)}). Add it to Allowed HTTPS domains in Edit -> Advanced options.`,
              });
            }
            return new VaultOperationError({
              code: "execution_failed",
              detail: scrubErrorDetail(
                `Failed to load passkey registration page: ${errorMessageOf(cause)}`,
                dynamicSecrets,
              ),
            });
          },
        });

        const checkPageOriginAndCaptcha = Effect.gen(function* () {
          if (blockedOriginUrl !== null) {
            return yield* new VaultOperationError({
              code: "origin_not_allowed",
              detail: `Passkey registration redirected to an unallowed origin (${formatSafeOrigin(blockedOriginUrl)}). Add it to Allowed HTTPS domains in Edit -> Advanced options.`,
            });
          }
          const currentUrl = typeof page.url === "function" ? page.url() : input.registrationUrl;
          if (!isUrlAllowedByOrigins(currentUrl, allowedAuthOrigins)) {
            return yield* new VaultOperationError({
              code: "origin_not_allowed",
              detail: `Passkey registration navigated to an unallowed origin (${formatSafeOrigin(currentUrl)}). Add it to Allowed HTTPS domains in Edit -> Advanced options.`,
            });
          }
          const hasCaptcha = yield* Effect.promise(() => detectCaptchaOnPage(page));
          if (hasCaptcha) {
            return yield* new VaultOperationError({
              code: "captcha_required",
              detail:
                "CAPTCHA detected during passkey registration. Complete registration manually in your browser.",
            });
          }
          return currentUrl;
        });

        const loadedUrl = yield* checkPageOriginAndCaptcha;

        let lastStep = "loaded_page";
        if (input.useSealedCredentials === true) {
          const webMaterial = yield* vault.resolveWebAuthMaterialInternal(input.profileId);
          const webCred = webMaterial.webCredential;
          if (webCred !== null) {
            if (webCred.password !== null) {
              dynamicSecrets.push({ name: "WEB_PASSWORD", value: webCred.password });
            }
            if (webCred.totpSecret !== null) {
              const totpSecret = webCred.totpSecret;
              dynamicSecrets.push({ name: "TOTP_SECRET", value: totpSecret });
              const totpNowMs = yield* Clock.currentTimeMillis;
              for (const code of safeTotpWindow(totpSecret, totpNowMs)) {
                dynamicSecrets.push({ name: "TOTP_CODE", value: code });
              }
            }

            const effectiveWebCredOrigins = expandTrustedAuthOrigins(
              webCred.allowedAuthOrigins,
              idpAdapter,
            );
            if (!isUrlAllowedByOrigins(loadedUrl, effectiveWebCredOrigins)) {
              return yield* new VaultOperationError({
                code: "origin_not_allowed",
                detail: `Current registration origin (${formatSafeOrigin(loadedUrl)}) is not listed in the sealed web credential's allowed auth origins.`,
              });
            }

            yield* Effect.tryPromise({
              try: async () => {
                lastStep = "waiting_for_login_form";
                await tryWaitForAnySelector(
                  page,
                  [...USERNAME_SELECTORS, ...PASSWORD_SELECTORS],
                  Math.min(stepTimeoutMs, 12_000),
                );
                if (!isUrlAllowedByOrigins(page.url(), effectiveWebCredOrigins)) return;

                const filledUser = await tryFillFirstVisible(
                  page,
                  USERNAME_SELECTORS,
                  webCred.username,
                  stepTimeoutMs,
                );
                if (filledUser) {
                  lastStep = "submitted_username";
                }
                if (filledUser && webCred.password !== null) {
                  const hasPasswordNow = await tryWaitForAnySelector(page, PASSWORD_SELECTORS, 800);
                  if (!hasPasswordNow) {
                    await tryClickFirstVisible(page, SUBMIT_SELECTORS, stepTimeoutMs);
                    await tryWaitForAnySelector(
                      page,
                      PASSWORD_SELECTORS,
                      Math.min(stepTimeoutMs, 10_000),
                    );
                  }
                }
                if (!isUrlAllowedByOrigins(page.url(), effectiveWebCredOrigins)) return;

                if (webCred.password !== null) {
                  const filledPass = await tryFillFirstVisible(
                    page,
                    PASSWORD_SELECTORS,
                    webCred.password,
                    stepTimeoutMs,
                  );
                  if (filledPass) {
                    lastStep = "submitted_password";
                    await tryClickFirstVisible(page, SUBMIT_SELECTORS, stepTimeoutMs);
                    if (typeof page.waitForTimeout === "function") {
                      await page.waitForTimeout(1_500);
                    }
                  }
                }

                if (webCred.totpSecret !== null) {
                  const hasTotp = await tryWaitForAnySelector(
                    page,
                    TOTP_SELECTORS,
                    Math.min(stepTimeoutMs, 10_000),
                  );
                  if (hasTotp && isUrlAllowedByOrigins(page.url(), effectiveWebCredOrigins)) {
                    const code = generateTotp(webCred.totpSecret);
                    dynamicSecrets.push({ name: "TOTP_CODE", value: code });
                    const filledTotp = await tryFillFirstVisible(
                      page,
                      TOTP_SELECTORS,
                      code,
                      stepTimeoutMs,
                    );
                    if (filledTotp) {
                      lastStep = "submitted_totp";
                      await tryClickFirstVisible(page, SUBMIT_SELECTORS, stepTimeoutMs);
                    }
                  }
                }

                // For AWS IAM Identity Center, wait for the redirect back to the Access Portal (*.awsapps.com)
                // before clicking MFA devices -> Register device -> Passkey/Security key.
                if (idpAdapter === "aws_sso") {
                  lastStep = "waiting_for_aws_portal_redirect";
                  const reachedPortal = await tryWaitForHostSuffix(
                    page,
                    ".awsapps.com",
                    Math.min(stepTimeoutMs, 15_000),
                  );
                  if (!reachedPortal) return;

                  lastStep = "waiting_for_aws_mfa_devices_link";
                  const mfaLinkSelectors = [
                    'a:has-text("MFA devices")',
                    'button:has-text("MFA devices")',
                  ];
                  const foundMfa = await tryWaitForAnySelector(
                    page,
                    mfaLinkSelectors,
                    Math.min(stepTimeoutMs, 12_000),
                  );
                  if (foundMfa) {
                    lastStep = "clicked_mfa_devices";
                    await tryClickFirstVisible(
                      page,
                      mfaLinkSelectors,
                      Math.min(stepTimeoutMs, 5_000),
                    );
                    const registerSelectors = [
                      'button:has-text("Register device")',
                      'a:has-text("Register device")',
                    ];
                    if (await tryWaitForAnySelector(page, registerSelectors, 8_000)) {
                      lastStep = "clicked_register_device";
                      await tryClickFirstVisible(page, registerSelectors, 5_000);
                      const passkeyOptionSelectors = [
                        'label:has-text("Security key")',
                        'label:has-text("Passkey")',
                        'label:has-text("Built-in")',
                        'input[value*="WEBAUTHN" i]',
                        'input[value*="FIDO" i]',
                      ];
                      if (await tryWaitForAnySelector(page, passkeyOptionSelectors, 8_000)) {
                        lastStep = "selected_passkey_option";
                        await tryClickFirstVisible(page, passkeyOptionSelectors, 5_000);
                        await tryClickFirstVisible(
                          page,
                          ['button:has-text("Next")', ...SUBMIT_SELECTORS],
                          5_000,
                        );
                        lastStep = "awaiting_webauthn_ceremony";
                      }
                    }
                  }
                }
              },
              catch: (cause) =>
                new VaultOperationError({
                  code: "execution_failed",
                  detail: scrubErrorDetail(
                    `Failed to autofill sealed credentials during passkey registration: ${errorMessageOf(cause)}`,
                    dynamicSecrets,
                  ),
                }),
            });
          }
        }

        active.session = { ...active.session, status: "awaiting_ceremony" };

        const deadlineMs = nowMs + registrationTimeoutMs;
        let registeredCredential: CdpWebAuthnCredential | null = null;
        let ceremonyUrl = loadedUrl;

        while (registeredCredential === null) {
          if (active.cancelled) {
            active.session = { ...active.session, status: "cancelled" };
            return active.session;
          }

          ceremonyUrl = yield* checkPageOriginAndCaptcha;

          const credentials = yield* Effect.tryPromise({
            try: () => readVirtualCredentials(cdp, authenticatorId!),
            catch: (cause) =>
              new VaultOperationError({
                code: "execution_failed",
                detail: scrubErrorDetail(
                  `Failed to inspect virtual authenticator credentials: ${errorMessageOf(cause)}`,
                  dynamicSecrets,
                ),
              }),
          });

          const created = credentials.find(
            (cred) =>
              typeof cred.credentialId === "string" &&
              cred.credentialId.length > 0 &&
              !seenCredentialIds.has(cred.credentialId),
          );
          if (created !== undefined) {
            registeredCredential = created;
            break;
          }

          const currentMs = yield* Clock.currentTimeMillis;
          if (currentMs >= deadlineMs) {
            return yield* new VaultOperationError({
              code: "execution_failed",
              detail: `Timed out waiting for passkey registration (step=${lastStep}, url=${formatSafeLocation(ceremonyUrl)}).`,
            });
          }

          const waitMs = Math.min(pollIntervalMs, Math.max(1, deadlineMs - currentMs));
          yield* Effect.raceFirst(
            Deferred.await(active.cancelSignal),
            Effect.sleep(Duration.millis(waitMs)),
          );
        }

        if (active.cancelled) {
          active.session = { ...active.session, status: "cancelled" };
          return active.session;
        }

        if (
          typeof registeredCredential.privateKey !== "string" ||
          registeredCredential.privateKey.trim().length === 0
        ) {
          return yield* new VaultOperationError({
            code: "crypto_error",
            detail: "Virtual authenticator did not export a PKCS#8 private key.",
          });
        }
        dynamicSecrets.push({
          name: "PASSKEY_PRIVATE_KEY",
          value: registeredCredential.privateKey,
        });

        const rawRpId =
          registeredCredential.rpId !== undefined && registeredCredential.rpId.trim().length > 0
            ? registeredCredential.rpId
            : new URL(ceremonyUrl).hostname;
        const rpCheck = validatePasskeyRpId(rawRpId, allowedAuthOrigins, ceremonyUrl);
        if (!rpCheck.ok) {
          return yield* new VaultOperationError({
            code: "origin_not_allowed",
            detail: rpCheck.detail,
          });
        }

        const credentialIdB64Url = base64ToBase64Url(registeredCredential.credentialId);
        const userHandleB64Url =
          typeof registeredCredential.userHandle === "string" &&
          registeredCredential.userHandle.length > 0
            ? base64ToBase64Url(registeredCredential.userHandle)
            : undefined;
        const signCounter =
          typeof registeredCredential.signCount === "number" &&
          Number.isInteger(registeredCredential.signCount) &&
          registeredCredential.signCount >= 0
            ? registeredCredential.signCount
            : 0;

        const savedPasskey: VaultPasskeyMetadata = yield* vault.saveRegisteredPasskeyInternal(
          {
            profileId: input.profileId,
            rpId: rpCheck.rpId,
            credentialIdB64Url,
            ...(userHandleB64Url === undefined ? {} : { userHandleB64Url }),
            ...(input.label === undefined ? {} : { label: input.label }),
            privateKeyPkcs8B64: registeredCredential.privateKey,
            signCounter,
            enrollmentSource: "idp_ceremony",
          },
          actorCtx,
        );

        active.session = {
          ...active.session,
          status: "completed",
          passkey: savedPasskey,
        };
        return active.session;
      }).pipe(
        Effect.catch((err) =>
          Effect.gen(function* () {
            const normalized = isVaultOperationError(err)
              ? new VaultOperationError({
                  code: err.code,
                  detail: scrubErrorDetail(err.detail, dynamicSecrets),
                })
              : new VaultOperationError({
                  code: "execution_failed",
                  detail: scrubErrorDetail(errorMessageOf(err), dynamicSecrets),
                });

            if (active.cancelled) {
              active.session = { ...active.session, status: "cancelled" };
              return active.session;
            }

            active.session = {
              ...active.session,
              status: "failed",
              errorMessage: normalized.detail,
            };

            yield* vault.recordSsoAuditInternal({
              actor: actorCtx.actor,
              threadId: actorCtx.threadId,
              action:
                normalized.code === "origin_not_allowed"
                  ? "sso.origin_blocked"
                  : "passkey.register_failed",
              targetName: profile.name,
              scope: scopeLabel,
              outcome: normalized.code === "origin_not_allowed" ? "denied" : "error",
              detail: normalized.detail,
            });

            return yield* normalized;
          }),
        ),
        Effect.ensuring(
          Effect.promise(closeLeaseIdempotent).pipe(
            Effect.andThen(
              Effect.sync(() => {
                active.closeLease = null;
              }),
            ),
          ),
        ),
      );

      return yield* runCeremony;
    });

  const cancelPasskeyRegistration: VaultPasskeyEnrollment["Service"]["cancelPasskeyRegistration"] =
    Effect.fn("VaultPasskeyEnrollment.cancelPasskeyRegistration")(function* (
      input,
      actorCtx = { actor: "user" },
    ) {
      const active = sessions.get(input.id);
      if (active === undefined) {
        return yield* new VaultOperationError({
          code: "not_found",
          detail: `Passkey registration session '${input.id}' was not found.`,
        });
      }
      if (
        active.session.status === "completed" ||
        active.session.status === "cancelled" ||
        active.session.status === "failed"
      ) {
        return;
      }
      active.cancelled = true;
      active.session = { ...active.session, status: "cancelled" };
      yield* Deferred.succeed(active.cancelSignal, undefined).pipe(Effect.ignore);
      if (active.closeLease !== null) {
        yield* Effect.promise(active.closeLease);
      }
      yield* vault.recordSsoAuditInternal({
        actor: actorCtx.actor,
        threadId: actorCtx.threadId,
        action: "passkey.register_cancel",
        targetName: active.session.profileId,
        scope: "global",
        outcome: "allowed",
        detail: `session=${input.id}`,
      });
    });

  const getRegistrationSession: VaultPasskeyEnrollment["Service"]["getRegistrationSession"] = (
    id,
  ) => Effect.sync(() => sessions.get(id)?.session ?? null);

  const listRegistrationSessions: VaultPasskeyEnrollment["Service"]["listRegistrationSessions"] =
    () => Effect.sync(() => Array.from(sessions.values(), (entry) => entry.session));

  return VaultPasskeyEnrollment.of({
    startPasskeyRegistration,
    cancelPasskeyRegistration,
    getRegistrationSession,
    listRegistrationSessions,
  });
});

export const layerWithOptions = (
  options: VaultPasskeyEnrollmentOptions,
): Layer.Layer<
  VaultPasskeyEnrollment,
  never,
  VaultService | ServerBrowser.HeadlessBrowserContextProvider
> => Layer.effect(VaultPasskeyEnrollment, make(options));

export const layer: Layer.Layer<
  VaultPasskeyEnrollment,
  never,
  VaultService | ServerBrowser.HeadlessBrowserContextProvider
> = Layer.effect(VaultPasskeyEnrollment, make());
