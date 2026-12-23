import type { VaultCliProvider, VaultCliSsoIdpAdapter } from "@harpia/contracts";
import type { Page } from "playwright-core";
import { getPublicSuffix } from "tldts";

export const DEFAULT_IDP_STEP_TIMEOUT_MS = 15_000;
export const DEFAULT_IDP_TOTAL_TIMEOUT_MS = 90_000;

export interface IdpStepSelectors {
  readonly deviceCodeInput: ReadonlyArray<string>;
  readonly deviceCodeSubmit: ReadonlyArray<string>;
  readonly usernameInput: ReadonlyArray<string>;
  readonly usernameSubmit: ReadonlyArray<string>;
  readonly passwordInput: ReadonlyArray<string>;
  readonly passwordSubmit: ReadonlyArray<string>;
  readonly totpInput: ReadonlyArray<string>;
  readonly totpSubmit: ReadonlyArray<string>;
  readonly passkeyTrigger: ReadonlyArray<string>;
  readonly confirmAllowButton: ReadonlyArray<string>;
  readonly successSelectors: ReadonlyArray<string>;
  readonly successTextPatterns: ReadonlyArray<RegExp>;
}

export interface IdpAdapter {
  readonly id: VaultCliSsoIdpAdapter;
  readonly displayName: string;
  readonly stepTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly selectors: IdpStepSelectors;
  readonly captchaSelectors: ReadonlyArray<string>;
  readonly captchaTextPatterns: ReadonlyArray<RegExp>;
  readonly unfamiliarMfaTextPatterns: ReadonlyArray<RegExp>;
  readonly matchesRpId: (rpId: string, originHost: string) => boolean;
}

export type CaptchaOrMfaDetection =
  | { readonly kind: "captcha_detected"; readonly detail: string }
  | { readonly kind: "unfamiliar_mfa"; readonly detail: string };

const COMMON_CAPTCHA_SELECTORS: ReadonlyArray<string> = [
  'iframe[src*="recaptcha"]',
  'iframe[title*="reCAPTCHA" i]',
  ".g-recaptcha",
  "#g-recaptcha",
  'iframe[src*="hcaptcha"]',
  ".h-captcha",
  'iframe[src*="challenges.cloudflare.com"]',
  ".cf-turnstile",
  'input[name="cf-turnstile-response"]',
  "awswaf-captcha",
  "#captcha-container",
  '[id*="waf-captcha"]',
  'iframe[src*="awswaf"]',
  "[data-captcha]",
  '[data-testid*="captcha" i]',
  'img[alt*="captcha" i]',
  'input[name*="captcha" i]',
];

const COMMON_CAPTCHA_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /verify\s+you\s+are\s+human/i,
  /i['’]?m\s+not\s+a\s+robot/i,
  /complete\s+(?:the\s+)?(?:security\s+)?captcha/i,
  /solve\s+(?:this\s+)?puzzle/i,
  /type\s+the\s+characters\s+(?:you\s+see|shown)/i,
  /human\s+verification/i,
  /bot\s+detection/i,
];

const COMMON_UNFAMILIAR_MFA_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /enter\s+the\s+(?:code|otp)\s+sent\s+(?:via|by|to)\s+(?:sms|text\s+message|phone)/i,
  /approve\s+(?:the\s+)?(?:sign-?in|request)\s+(?:on|in)\s+your\s+(?:phone|device|mobile\s+app)/i,
  /we\s+sent\s+a\s+(?:push\s+)?notification\s+to\s+your/i,
  /check\s+your\s+email\s+for\s+a\s+verification\s+code/i,
  /answer\s+the\s+phone\s+call/i,
];

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Checks whether `rpId` is a valid WebAuthn relying-party identifier for `originHost`.
 * Rejects empty strings and public/private suffixes (via tldts) except explicit loopback.
 */
export function isRpIdValidForOriginHost(rpId: string, originHost: string): boolean {
  const normalizedRpId = normalizeHost(rpId);
  const normalizedHost = normalizeHost(originHost);
  if (normalizedRpId.length === 0 || normalizedHost.length === 0) {
    return false;
  }
  if (normalizedRpId === "localhost") {
    return normalizedHost === "localhost";
  }
  if (normalizedRpId === "127.0.0.1") {
    return normalizedHost === "127.0.0.1";
  }
  const suffix = getPublicSuffix(normalizedRpId, { allowPrivateDomains: true });
  if (suffix === null || suffix === normalizedRpId) {
    return false;
  }
  return normalizedHost === normalizedRpId || normalizedHost.endsWith(`.${normalizedRpId}`);
}

const AWS_SSO_ADAPTER: IdpAdapter = {
  id: "aws_sso",
  displayName: "AWS IAM Identity Center",
  stepTimeoutMs: DEFAULT_IDP_STEP_TIMEOUT_MS,
  totalTimeoutMs: DEFAULT_IDP_TOTAL_TIMEOUT_MS,
  selectors: {
    deviceCodeInput: [
      'input[name="userCode"]',
      'input[name="user_code"]',
      "input#verification_code",
      'input[data-testid="verification-code-input"]',
    ],
    deviceCodeSubmit: [
      "button#cli_verification_btn",
      'button[data-testid="verification-code-submit"]',
      'button[type="submit"]',
    ],
    usernameInput: [
      'input[name="username"]',
      'input#awsui-input-0:not([type="password"])',
      'input[autocomplete="username"]',
      'input[type="email"]',
    ],
    usernameSubmit: [
      'button[data-testid="test-primary-button"]',
      'button[data-testid="test-next-button"]',
      "button#next_button",
      'button[type="submit"]',
    ],
    passwordInput: ['input[name="password"]', 'input[type="password"]'],
    passwordSubmit: [
      'button[data-testid="test-primary-button"]',
      'button[data-testid="test-next-button"]',
      "button#signin_button",
      'button[type="submit"]',
    ],
    totpInput: [
      'input[name="mfaCode"]',
      'input[name="totp"]',
      'input[name="otp"]',
      'input[autocomplete="one-time-code"]',
      'input[inputmode="numeric"]',
      'input[id^="awsui-input-"][type="text"]',
      'input[id^="awsui-input-"][type="tel"]',
      'input[id^="awsui-input-"][type="number"]',
    ],
    totpSubmit: [
      'button[data-testid="test-primary-button"]',
      'button[data-testid="test-next-button"]',
      "button#mfa_submit",
      'button[type="submit"]',
    ],
    passkeyTrigger: [
      'button[data-testid="passkey-signin-button"]',
      'button[data-testid="webauthn-trigger"]',
      "button#passkey_button",
      'button:has-text("Use a passkey")',
      'button:has-text("Sign in with a passkey")',
      'button:has-text("Use a security key")',
      'button:has-text("Sign in with a security key")',
      'button:has-text("Use a built-in authenticator")',
      'button:has-text("Verify with passkey")',
    ],
    confirmAllowButton: [
      "button#cli_login_button",
      'button[data-testid="allow-access-button"]',
      'button[data-testid="confirm-device-button"]',
      'button[data-testid="test-allow-button"]',
      'button[name="allow"]',
      'button:has-text("Allow access")',
      'button:has-text("Confirm and continue")',
      'button:has-text("Allow")',
    ],
    successSelectors: [
      '[data-testid="sso-approved"]',
      '[data-testid="device-authorized"]',
      ".awsui-alert-type-success",
    ],
    successTextPatterns: [
      /request\s+approved/i,
      /you\s+can\s+close\s+this\s+window/i,
      /access\s+(?:has\s+been\s+)?granted/i,
      /device\s+(?:is\s+)?authorized/i,
    ],
  },
  captchaSelectors: COMMON_CAPTCHA_SELECTORS,
  captchaTextPatterns: COMMON_CAPTCHA_TEXT_PATTERNS,
  unfamiliarMfaTextPatterns: COMMON_UNFAMILIAR_MFA_TEXT_PATTERNS,
  matchesRpId: (rpId, originHost) => isRpIdValidForOriginHost(rpId, originHost),
};

const GITHUB_ADAPTER: IdpAdapter = {
  id: "github",
  displayName: "GitHub",
  stepTimeoutMs: DEFAULT_IDP_STEP_TIMEOUT_MS,
  totalTimeoutMs: DEFAULT_IDP_TOTAL_TIMEOUT_MS,
  selectors: {
    deviceCodeInput: [
      'input[name="user_code"]',
      "input#user-code",
      'input[data-testid="device-code-input"]',
    ],
    deviceCodeSubmit: ['button[type="submit"]', 'input[type="submit"]'],
    usernameInput: [
      "input#login_field",
      'input[name="login"]',
      'input[autocomplete="username"]',
      'input[type="email"]',
    ],
    usernameSubmit: ['input[name="commit"]', 'button[type="submit"]'],
    passwordInput: ["input#password", 'input[name="password"]', 'input[type="password"]'],
    passwordSubmit: ['input[name="commit"]', 'button[type="submit"]'],
    totpInput: [
      "input#app_totp",
      'input[name="app_otp"]',
      'input[name="otp"]',
      'input[autocomplete="one-time-code"]',
    ],
    totpSubmit: ['button[type="submit"]', 'input[type="submit"]'],
    passkeyTrigger: [
      'button[data-testid="passkey-signin-button"]',
      "button.js-webauthn-confirm-button",
      'button[data-action*="webauthn"]',
    ],
    confirmAllowButton: [
      "button#js-oauth-authorize-btn",
      'button[name="authorize"]',
      'button[data-testid="authorize-button"]',
    ],
    successSelectors: ['[data-testid="device-authorized"]', ".device-confirmation-success"],
    successTextPatterns: [
      /congratulations,?\s+you['’]?re\s+all\s+set/i,
      /your\s+device\s+is\s+now\s+connected/i,
      /authorization\s+complete/i,
    ],
  },
  captchaSelectors: [...COMMON_CAPTCHA_SELECTORS, 'iframe[src*="octocaptcha"]'],
  captchaTextPatterns: COMMON_CAPTCHA_TEXT_PATTERNS,
  unfamiliarMfaTextPatterns: [
    ...COMMON_UNFAMILIAR_MFA_TEXT_PATTERNS,
    /open\s+github\s+mobile/i,
    /enter\s+the\s+digits\s+shown\s+in\s+github\s+mobile/i,
  ],
  matchesRpId: (rpId, originHost) => isRpIdValidForOriginHost(rpId, originHost),
};

const GOOGLE_ADAPTER: IdpAdapter = {
  id: "google",
  displayName: "Google",
  stepTimeoutMs: DEFAULT_IDP_STEP_TIMEOUT_MS,
  totalTimeoutMs: DEFAULT_IDP_TOTAL_TIMEOUT_MS,
  selectors: {
    deviceCodeInput: ['input[name="user_code"]', "input#code", 'input[aria-label*="code" i]'],
    deviceCodeSubmit: ['button[type="submit"]', "#next", 'button[data-testid="continue-button"]'],
    usernameInput: [
      "input#identifierId",
      'input[name="identifier"]',
      'input[type="email"]',
      'input[autocomplete="username"]',
    ],
    usernameSubmit: ["#identifierNext button", "#identifierNext", 'button[type="submit"]'],
    passwordInput: ['input[name="Passwd"]', 'input[name="password"]', 'input[type="password"]'],
    passwordSubmit: ["#passwordNext button", "#passwordNext", 'button[type="submit"]'],
    totpInput: ["input#totpPin", 'input[name="totpPin"]', 'input[autocomplete="one-time-code"]'],
    totpSubmit: ["#totpNext button", "#totpNext", 'button[type="submit"]'],
    passkeyTrigger: [
      'button[data-testid="passkey-signin-button"]',
      'button[data-challenge-type="passkey"]',
    ],
    confirmAllowButton: [
      "#submit_approve_access button",
      "#submit_approve_access",
      'button[data-testid="allow-button"]',
      'button[name="allow"]',
    ],
    successSelectors: ['[data-testid="device-authorized"]', '[data-testid="sso-approved"]'],
    successTextPatterns: [
      /success!?\s+device\s+connected/i,
      /you\s+are\s+now\s+authenticated/i,
      /authorization\s+approved/i,
    ],
  },
  captchaSelectors: [...COMMON_CAPTCHA_SELECTORS, "img#captchaimg", "input#ca"],
  captchaTextPatterns: COMMON_CAPTCHA_TEXT_PATTERNS,
  unfamiliarMfaTextPatterns: [
    ...COMMON_UNFAMILIAR_MFA_TEXT_PATTERNS,
    /tap\s+yes\s+on\s+your\s+(?:phone|tablet)/i,
    /open\s+the\s+gmail\s+app/i,
  ],
  matchesRpId: (rpId, originHost) => isRpIdValidForOriginHost(rpId, originHost),
};

const GENERIC_ADAPTER: IdpAdapter = {
  id: "generic",
  displayName: "Generic RFC 8628 Device Flow",
  stepTimeoutMs: DEFAULT_IDP_STEP_TIMEOUT_MS,
  totalTimeoutMs: DEFAULT_IDP_TOTAL_TIMEOUT_MS,
  selectors: {
    deviceCodeInput: [
      'input[name="user_code"]',
      'input[name="userCode"]',
      'input[name="code"]',
      "input#user_code",
      'input[data-testid="device-code-input"]',
    ],
    deviceCodeSubmit: ['button[type="submit"]', 'input[type="submit"]'],
    usernameInput: [
      'input[name="username"]',
      'input[name="email"]',
      'input[autocomplete="username"]',
      'input[type="email"]',
    ],
    usernameSubmit: ['button[type="submit"]', 'input[type="submit"]'],
    passwordInput: ['input[name="password"]', 'input[type="password"]'],
    passwordSubmit: ['button[type="submit"]', 'input[type="submit"]'],
    totpInput: [
      'input[name="totp"]',
      'input[name="otp"]',
      'input[name="mfa_code"]',
      'input[autocomplete="one-time-code"]',
    ],
    totpSubmit: ['button[type="submit"]', 'input[type="submit"]'],
    passkeyTrigger: [
      'button[data-testid="passkey-signin-button"]',
      'button[data-webauthn="true"]',
      "button#passkey-signin",
    ],
    confirmAllowButton: [
      'button[data-testid="allow-button"]',
      'button[name="allow"]',
      'button[name="approve"]',
      "button#allow-button",
      'button[value="allow"]',
    ],
    successSelectors: ['[data-testid="sso-approved"]', '[data-testid="device-authorized"]'],
    successTextPatterns: [
      /device\s+(?:is\s+)?authorized/i,
      /authorization\s+(?:complete|approved|succeeded)/i,
      /request\s+approved/i,
      /you\s+can\s+close\s+this\s+(?:tab|window)/i,
    ],
  },
  captchaSelectors: COMMON_CAPTCHA_SELECTORS,
  captchaTextPatterns: COMMON_CAPTCHA_TEXT_PATTERNS,
  unfamiliarMfaTextPatterns: COMMON_UNFAMILIAR_MFA_TEXT_PATTERNS,
  matchesRpId: (rpId, originHost) => isRpIdValidForOriginHost(rpId, originHost),
};

const IDP_ADAPTERS: Readonly<Record<VaultCliSsoIdpAdapter, IdpAdapter>> = {
  aws_sso: AWS_SSO_ADAPTER,
  github: GITHUB_ADAPTER,
  google: GOOGLE_ADAPTER,
  generic: GENERIC_ADAPTER,
};

export function getIdpAdapter(adapterId: VaultCliSsoIdpAdapter): IdpAdapter {
  return IDP_ADAPTERS[adapterId];
}

export function resolveIdpAdapter(
  provider: VaultCliProvider,
  configured?: VaultCliSsoIdpAdapter,
): IdpAdapter {
  if (configured !== undefined) {
    return IDP_ADAPTERS[configured];
  }
  switch (provider) {
    case "aws":
      return AWS_SSO_ADAPTER;
    case "gh":
      return GITHUB_ADAPTER;
    case "gcloud":
      return GOOGLE_ADAPTER;
    default:
      return GENERIC_ADAPTER;
  }
}

async function isSelectorVisible(page: Page, selector: string): Promise<boolean> {
  try {
    const locator = page.locator(selector).first();
    const count = await locator.count();
    if (count === 0) return false;
    return await locator.isVisible();
  } catch {
    return false;
  }
}

async function readPageText(page: Page): Promise<string> {
  try {
    const text = await page.locator("body").innerText();
    return text.slice(0, 16_000);
  } catch {
    return "";
  }
}

/**
 * Inspects the current page for CAPTCHA widgets or unfamiliar MFA challenges.
 * Never attempts to solve or bypass a CAPTCHA.
 */
export async function detectCaptchaOrUnfamiliarMfa(
  page: Page,
  adapter: IdpAdapter,
): Promise<CaptchaOrMfaDetection | null> {
  for (const selector of adapter.captchaSelectors) {
    if (await isSelectorVisible(page, selector)) {
      return {
        kind: "captcha_detected",
        detail: `CAPTCHA or anti-bot challenge detected (${selector}). Complete sign-in manually via Open in Browser.`,
      };
    }
  }

  const bodyText = await readPageText(page);
  if (bodyText.length === 0) {
    return null;
  }

  for (const pattern of adapter.captchaTextPatterns) {
    if (pattern.test(bodyText)) {
      return {
        kind: "captcha_detected",
        detail:
          "CAPTCHA or human-verification challenge detected on the IdP page. Complete sign-in manually via Open in Browser.",
      };
    }
  }

  for (const pattern of adapter.unfamiliarMfaTextPatterns) {
    if (pattern.test(bodyText)) {
      return {
        kind: "unfamiliar_mfa",
        detail:
          "Unfamiliar MFA challenge (SMS, email, or mobile push) detected on the IdP page. Complete sign-in manually via Open in Browser.",
      };
    }
  }

  return null;
}

export async function detectIdpSuccess(page: Page, adapter: IdpAdapter): Promise<boolean> {
  for (const selector of adapter.selectors.successSelectors) {
    if (await isSelectorVisible(page, selector)) {
      return true;
    }
  }

  const bodyText = await readPageText(page);
  if (bodyText.length === 0) {
    return false;
  }
  return adapter.selectors.successTextPatterns.some((pattern) => pattern.test(bodyText));
}
