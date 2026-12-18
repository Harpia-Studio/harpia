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
import { resolveIdpAdapter } from "./VaultSsoIdpAdapters.ts";
import { expandTrustedAuthOrigins, isUrlAllowedByOrigins } from "./VaultSsoParsers.ts";
import { generateTotp, generateTotpWindow } from "./VaultTotp.ts";

const DEFAULT_REGISTRATION_TIMEOUT_MS = 90_000;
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
  'button[data-testid="test-next-button"]',
  "button#next_button",
  "button#signin_button",
  "button#mfa_submit",
  'button[type="submit"]',
  'input[type="submit"]',
] as const;

const AWS_MFA_SWITCHER_SELECTORS = [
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
] as const;

const AWS_TOTP_RADIO_SELECTORS = [
  'input[type="radio"][value="TOTP"]',
  'label:has-text("Authenticator app")',
] as const;

const AWS_PASSKEY_RADIO_SELECTORS = [
  'input[type="radio"][value="WEBAUTHN_PLATFORM_AUTHENTICATOR"]',
  'input[type="radio"][value="WEBAUTHN_SECURITY_KEY"]',
  'label:has-text("Built-in authenticator")',
  'label:has-text("Security key")',
  'label:has-text("Passkey")',
  'input[value*="WEBAUTHN" i]',
  'input[value*="FIDO" i]',
] as const;

const AWS_DEVICE_NAME_SELECTORS = [
  'input[name*="deviceName" i]',
  'input[name*="name" i]',
  'input[placeholder*="name" i]',
  'input[id^="awsui-input-"][type="text"]',
  'input[type="text"]',
] as const;

const AWS_POST_CEREMONY_CONFIRM_SELECTORS = [
  'button[data-testid="test-primary-button"]',
  'button[data-testid="test-done-button"]',
  'button:has-text("Done")',
  'button:has-text("Save")',
  'button:has-text("Submit")',
  'button:has-text("Continue")',
  'button[type="submit"]',
] as const;

const AWS_COOKIE_DECLINE_SELECTORS = [
  '[role="dialog"] button:has-text("Decline")',
  'button:has-text("Decline")',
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
    return `${parsed.origin}${parsed.pathname}${parsed.hash}`;
  } catch {
    return "(invalid-url)";
  }
}

async function trySelectFirstVisibleRadio(
  page: Page,
  selectors: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<boolean> {
  if (typeof page.locator !== "function") return false;
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      const count = typeof locator.count === "function" ? await locator.count() : 1;
      if (count === 0) continue;
      const disabled =
        typeof locator.isDisabled === "function"
          ? await locator.isDisabled({ timeout: 250 }).catch(() => false)
          : false;
      if (disabled) continue;
      if (selector.startsWith("input") && typeof locator.check === "function") {
        await locator.check({ force: true, timeout: timeoutMs });
        return true;
      }
      const visible = await locator.isVisible({ timeout: Math.min(timeoutMs, 1000) });
      if (!visible) continue;
      await locator.click({ force: true, timeout: timeoutMs });
      return true;
    } catch {
      // Try next selector.
    }
  }
  return false;
}

async function tryClickFirstVisible(
  page: Page,
  selectors: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<boolean> {
  if (typeof page.locator !== "function") return false;
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      const visible = await locator.isVisible({ timeout: Math.min(timeoutMs, 1000) });
      if (!visible) continue;
      const disabled =
        typeof locator.isDisabled === "function"
          ? await locator.isDisabled({ timeout: 250 }).catch(() => false)
          : false;
      if (disabled) continue;
      await locator.click({ timeout: timeoutMs });
      return true;
    } catch {
      // Try next selector.
    }
  }
  return false;
}

async function hasAnyVisibleSelector(
  page: Page,
  selectors: ReadonlyArray<string>,
): Promise<boolean> {
  if (typeof page.locator !== "function") return false;
  for (const selector of selectors) {
    try {
      const visible = await page.locator(selector).first().isVisible({ timeout: 200 });
      if (visible) return true;
    } catch {
      // Try next selector.
    }
  }
  return false;
}

function buildAwsSecurityUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.hostname.toLowerCase().endsWith(".awsapps.com")) {
      return null;
    }
    if (parsed.hash.toLowerCase().includes("/security")) {
      return null;
    }
    const basePath = parsed.pathname.replace(/\/+$/, "") || "/start";
    return `${parsed.origin}${basePath}/#/security`;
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

async function readVirtualCredentialsFromAll(
  cdp: CDPSession,
  authenticatorIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<CdpWebAuthnCredential>> {
  const all: Array<CdpWebAuthnCredential> = [];
  for (const authenticatorId of authenticatorIds) {
    const creds = await readVirtualCredentials(cdp, authenticatorId);
    all.push(...creds);
  }
  return all;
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
      const idpAdapter = resolveIdpAdapter(profile.provider, profile.sso?.idpAdapter).id;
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
      const authenticatorIds: Array<string> = [];
      let blockedOriginUrl: string | null = null;

      const closeLeaseIdempotent = async () => {
        if (leaseClosed || lease === null) return;
        leaseClosed = true;
        const currentLease = lease;
        for (const currentAuthId of authenticatorIds) {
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
            // Attach both internal (platform) and usb (cross-platform) virtual authenticators so
            // IdPs can register either Built-in authenticator or Security key depending on platform rules.
            for (const transport of ["internal", "usb"] as const) {
              const added = (await cdp.send("WebAuthn.addVirtualAuthenticator", {
                options: {
                  protocol: "ctap2",
                  transport,
                  hasResidentKey: true,
                  hasUserVerification: true,
                  isUserVerified: true,
                  automaticPresenceSimulation: true,
                },
              })) as { readonly authenticatorId?: string };
              if (
                typeof added.authenticatorId === "string" &&
                added.authenticatorId.length > 0 &&
                !authenticatorIds.includes(added.authenticatorId)
              ) {
                authenticatorIds.push(added.authenticatorId);
              }
            }
            if (authenticatorIds.length === 0) {
              throw new Error("CDP did not return a virtual authenticatorId.");
            }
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
          try: () => readVirtualCredentialsFromAll(cdp, authenticatorIds),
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
        let resolvedWebCred: {
          readonly username: string;
          readonly password: string | null;
          readonly totpSecret: string | null;
          readonly effectiveOrigins: ReadonlyArray<string>;
        } | null = null;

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

            resolvedWebCred = {
              username: webCred.username,
              password: webCred.password,
              totpSecret: webCred.totpSecret,
              effectiveOrigins: effectiveWebCredOrigins,
            };
          }
        }

        active.session = { ...active.session, status: "awaiting_ceremony" };

        const deadlineMs = nowMs + registrationTimeoutMs;
        let registeredCredential: CdpWebAuthnCredential | null = null;
        let ceremonyUrl = loadedUrl;

        let submittedUsername = false;
        let submittedPassword = false;
        let submittedTotp = false;
        let securityNavAttempts = 0;
        let lastSecurityNavAtMs = 0;
        let firstSeenPortalAtMs = 0;
        let clickedRegisterDevice = false;
        let submittedPasskeyOption = false;

        const runOneAutofillStep = async (currentUrl: string, currentMs: number): Promise<void> => {
          if (resolvedWebCred === null || typeof page.locator !== "function") {
            return;
          }

          const waitBrief = async (ms: number) => {
            if (typeof page.waitForTimeout === "function") {
              await page.waitForTimeout(ms);
            }
          };

          // Dismiss AWS Access Portal cookie banner whenever it covers the page.
          if (await tryClickFirstVisible(page, AWS_COOKIE_DECLINE_SELECTORS, 1_000)) {
            lastStep = "dismissed_cookie_banner";
            await waitBrief(250);
            return;
          }

          // 1. AWS MFA device type selection page (mfa/register): pick Passkey/Built-in -> Next.
          if (idpAdapter === "aws_sso" && !submittedPasskeyOption) {
            const picked = await trySelectFirstVisibleRadio(
              page,
              AWS_PASSKEY_RADIO_SELECTORS,
              Math.min(stepTimeoutMs, 5_000),
            );
            if (picked) {
              lastStep = "selected_passkey_option";
              await waitBrief(250);
              const clickedNext = await tryClickFirstVisible(
                page,
                [
                  'button[data-testid="test-next-button"]',
                  'button:has-text("Next")',
                  ...SUBMIT_SELECTORS,
                ],
                Math.min(stepTimeoutMs, 5_000),
              );
              if (clickedNext) {
                submittedPasskeyOption = true;
                lastStep = "awaiting_webauthn_ceremony";
              }
              return;
            }
          }

          // 2. AWS Access Portal (*.awsapps.com): open /#/security and click Register device.
          let currentHost = "";
          let currentHash = "";
          try {
            const parsedUrl = new URL(currentUrl);
            currentHost = parsedUrl.hostname.toLowerCase();
            currentHash = parsedUrl.hash;
          } catch {
            currentHost = "";
            currentHash = "";
          }

          if (idpAdapter === "aws_sso" && currentHost.endsWith(".awsapps.com")) {
            if (firstSeenPortalAtMs === 0) {
              firstSeenPortalAtMs = currentMs;
            }
            const registerSelectors = [
              'button:has-text("Register device")',
              'a:has-text("Register device")',
            ];
            if (
              !clickedRegisterDevice &&
              (await tryClickFirstVisible(page, registerSelectors, Math.min(stepTimeoutMs, 5_000)))
            ) {
              clickedRegisterDevice = true;
              lastStep = "clicked_register_device";
              await waitBrief(600);
              return;
            }

            const securityUrl = buildAwsSecurityUrl(currentUrl);
            // Once the SPA has populated "#/" (or after 2.5s on "/start/"), navigate straight to "#/security".
            const readyForSecurityNav =
              currentHash.startsWith("#/") || currentMs - firstSeenPortalAtMs >= 2_500;
            if (
              readyForSecurityNav &&
              securityUrl !== null &&
              securityNavAttempts < 4 &&
              currentMs - lastSecurityNavAtMs >= 2_000
            ) {
              securityNavAttempts += 1;
              lastSecurityNavAtMs = currentMs;
              lastStep = "navigating_to_aws_security";
              if (currentHash.startsWith("#/") && typeof page.evaluate === "function") {
                await page.evaluate(() => {
                  const loc = (globalThis as { readonly location?: { hash: string } }).location;
                  if (loc !== undefined) {
                    loc.hash = "#/security";
                  }
                });
              } else {
                await page.goto(securityUrl, {
                  waitUntil: "domcontentloaded",
                  timeout: stepTimeoutMs,
                });
              }
              await waitBrief(600);
              return;
            }
            return;
          }

          // 3. IdP credential steps (only on origins trusted by the sealed web credential).
          if (!isUrlAllowedByOrigins(currentUrl, resolvedWebCred.effectiveOrigins)) {
            return;
          }

          if (
            !submittedPassword &&
            resolvedWebCred.password !== null &&
            (await hasAnyVisibleSelector(page, PASSWORD_SELECTORS))
          ) {
            if (!submittedUsername && (await hasAnyVisibleSelector(page, USERNAME_SELECTORS))) {
              await tryFillFirstVisible(
                page,
                USERNAME_SELECTORS,
                resolvedWebCred.username,
                stepTimeoutMs,
              );
              submittedUsername = true;
            }
            const filledPass = await tryFillFirstVisible(
              page,
              PASSWORD_SELECTORS,
              resolvedWebCred.password,
              stepTimeoutMs,
            );
            if (filledPass) {
              submittedPassword = true;
              lastStep = "submitted_password";
              await tryClickFirstVisible(page, SUBMIT_SELECTORS, stepTimeoutMs);
              await waitBrief(800);
              return;
            }
          }

          if (!submittedUsername && (await hasAnyVisibleSelector(page, USERNAME_SELECTORS))) {
            const filledUser = await tryFillFirstVisible(
              page,
              USERNAME_SELECTORS,
              resolvedWebCred.username,
              stepTimeoutMs,
            );
            if (filledUser) {
              submittedUsername = true;
              lastStep = "submitted_username";
              await tryClickFirstVisible(page, SUBMIT_SELECTORS, stepTimeoutMs);
              await waitBrief(700);
              return;
            }
          }

          if (
            resolvedWebCred.totpSecret !== null &&
            !submittedTotp &&
            (submittedPassword || submittedUsername)
          ) {
            if (await hasAnyVisibleSelector(page, TOTP_SELECTORS)) {
              const code = generateTotp(resolvedWebCred.totpSecret);
              dynamicSecrets.push({ name: "TOTP_CODE", value: code });
              const filledTotp = await tryFillFirstVisible(
                page,
                TOTP_SELECTORS,
                code,
                stepTimeoutMs,
              );
              if (filledTotp) {
                submittedTotp = true;
                lastStep = "submitted_totp";
                await tryClickFirstVisible(page, SUBMIT_SELECTORS, stepTimeoutMs);
                await waitBrief(900);
                return;
              }
            }

            if (
              submittedPassword &&
              (await trySelectFirstVisibleRadio(
                page,
                AWS_TOTP_RADIO_SELECTORS,
                Math.min(stepTimeoutMs, 3_000),
              ))
            ) {
              lastStep = "selected_totp_mfa_method";
              await waitBrief(200);
              await tryClickFirstVisible(
                page,
                [
                  'button[data-testid="test-next-button"]',
                  'button:has-text("Next")',
                  ...SUBMIT_SELECTORS,
                ],
                Math.min(stepTimeoutMs, 3_000),
              );
              await waitBrief(700);
              return;
            }

            if (
              submittedPassword &&
              (await tryClickFirstVisible(
                page,
                AWS_MFA_SWITCHER_SELECTORS,
                Math.min(stepTimeoutMs, 3_000),
              ))
            ) {
              lastStep = "switched_mfa_method";
              await waitBrief(700);
            }
          }
        };

        while (registeredCredential === null) {
          if (active.cancelled) {
            active.session = { ...active.session, status: "cancelled" };
            return active.session;
          }

          ceremonyUrl = yield* checkPageOriginAndCaptcha;

          const credentials = yield* Effect.tryPromise({
            try: () => readVirtualCredentialsFromAll(cdp, authenticatorIds),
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
            const heading = yield* Effect.promise(() => readSafePageHeading(page));
            const headingSuffix = heading !== null ? `, heading="${heading}"` : "";
            return yield* new VaultOperationError({
              code: "execution_failed",
              detail: `Timed out waiting for passkey registration (step=${lastStep}, url=${formatSafeLocation(ceremonyUrl)}${headingSuffix}).`,
            });
          }

          if (resolvedWebCred !== null) {
            yield* Effect.tryPromise({
              try: () => runOneAutofillStep(ceremonyUrl, currentMs),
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

          const postStepMs = yield* Clock.currentTimeMillis;
          const waitMs = Math.min(pollIntervalMs, Math.max(1, deadlineMs - postStepMs));
          yield* Effect.raceFirst(
            Deferred.await(active.cancelSignal),
            Effect.sleep(Duration.millis(waitMs)),
          );
        }

        if (active.cancelled) {
          active.session = { ...active.session, status: "cancelled" };
          return active.session;
        }

        // AWS IAM Identity Center shows a post-ceremony device-name / Done confirmation screen
        // before persisting the new passkey on its backend. Complete it before tearing down.
        if (
          idpAdapter === "aws_sso" &&
          input.useSealedCredentials === true &&
          typeof page.locator === "function"
        ) {
          yield* Effect.promise(async () => {
            const deviceName =
              typeof input.label === "string" && input.label.trim().length > 0
                ? input.label.trim()
                : "Harpia Passkey";
            let filledName = false;
            for (let attempt = 0; attempt < 16; attempt += 1) {
              try {
                const postUrl = page.url();
                if (new URL(postUrl).hostname.toLowerCase().endsWith(".awsapps.com")) {
                  break;
                }
              } catch {
                // Ignore transient URL errors during navigation.
              }
              if (!filledName && (await hasAnyVisibleSelector(page, AWS_DEVICE_NAME_SELECTORS))) {
                const filled = await tryFillFirstVisible(
                  page,
                  AWS_DEVICE_NAME_SELECTORS,
                  deviceName,
                  3_000,
                );
                if (filled) {
                  filledName = true;
                  await tryClickFirstVisible(page, AWS_POST_CEREMONY_CONFIRM_SELECTORS, 3_000);
                }
              } else {
                await tryClickFirstVisible(page, AWS_POST_CEREMONY_CONFIRM_SELECTORS, 1_500);
              }
              if (typeof page.waitForTimeout === "function") {
                await page.waitForTimeout(400);
              }
            }
          });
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
