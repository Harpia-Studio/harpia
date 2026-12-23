import type {
  VaultCliProfileMetadata,
  VaultCliProvider,
  VaultCliSsoIdpAdapter,
} from "@harpia/contracts";

export interface ParsedSsoDeviceFlow {
  readonly verificationUrl?: string;
  readonly userCode?: string;
}

export interface IncrementalSsoParseState {
  readonly buffer: string;
  readonly verificationUrl?: string;
  readonly userCode?: string;
}

const MAX_PARSE_BUFFER_CHARS = 64 * 1024;
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\]8;[^;\x07\x1b]*;[^\x07\x1b]*(?:\x07|\x1b\\))/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>`]+/gi;

function stripAnsi(input: string): string {
  return input.replaceAll(ANSI_ESCAPE_RE, "");
}

function cleanMatchedUrl(raw: string): string {
  return raw.replace(/[.,;:!?)\]]+$/, "");
}

function extractHttpsUrls(text: string): ReadonlyArray<string> {
  const matches = text.match(HTTPS_URL_RE);
  if (matches === null) return [];
  const results: Array<string> = [];
  for (const raw of matches) {
    const cleaned = cleanMatchedUrl(raw);
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === "https:" && parsed.username === "" && parsed.password === "") {
        results.push(cleaned);
      }
    } catch {
      // Ignore malformed URL fragments.
    }
  }
  return results;
}

function extractUserCodeFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const param = parsed.searchParams.get("user_code")?.trim();
    if (param !== undefined && param.length >= 4 && param.length <= 32) {
      return param;
    }
    if (parsed.hash.includes("user_code=")) {
      const queryIdx = parsed.hash.indexOf("?");
      const hashQuery =
        queryIdx >= 0 ? parsed.hash.slice(queryIdx + 1) : parsed.hash.replace(/^#/, "");
      const hashParam = new URLSearchParams(hashQuery).get("user_code")?.trim();
      if (hashParam !== undefined && hashParam.length >= 4 && hashParam.length <= 32) {
        return hashParam;
      }
    }
  } catch {
    // Ignore malformed URLs.
  }
  return undefined;
}

function resolveAdapter(
  provider: VaultCliProvider,
  idpAdapter: VaultCliSsoIdpAdapter | undefined,
): VaultCliSsoIdpAdapter {
  if (idpAdapter !== undefined) return idpAdapter;
  if (provider === "aws") return "aws_sso";
  if (provider === "gh") return "github";
  if (provider === "gcloud") return "google";
  return "generic";
}

function parseAwsSso(text: string): ParsedSsoDeviceFlow {
  const urls = extractHttpsUrls(text);
  const verificationUrl =
    urls.find(
      (url) =>
        url.includes("device.sso.") || url.includes(".awsapps.com") || url.includes("user_code="),
    ) ?? urls[0];

  let userCode =
    verificationUrl !== undefined ? extractUserCodeFromUrl(verificationUrl) : undefined;
  if (userCode === undefined) {
    const codeMatch =
      /(?:then\s+)?enter\s+the\s+code\s*:?\s*(?:\r?\n\s*)*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(
        text,
      ) ?? /user[_ ]code\s*[:=]\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/i.exec(text);
    if (codeMatch?.[1] !== undefined) {
      userCode = codeMatch[1].toUpperCase();
    }
  }

  return {
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
    ...(userCode !== undefined ? { userCode } : {}),
  };
}

function parseGitHubSso(text: string): ParsedSsoDeviceFlow {
  const urls = extractHttpsUrls(text);
  const verificationUrl =
    urls.find((url) => url.includes("/login/device")) ??
    urls.find((url) => url.includes("github.com")) ??
    urls[0];

  let userCode =
    verificationUrl !== undefined ? extractUserCodeFromUrl(verificationUrl) : undefined;
  if (userCode === undefined) {
    const codeMatch =
      /(?:one-time\s+code|verification\s+code|enter\s+(?:the\s+)?code)\s*[:=]\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(
        text,
      );
    if (codeMatch?.[1] !== undefined) {
      userCode = codeMatch[1].toUpperCase();
    }
  }

  return {
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
    ...(userCode !== undefined ? { userCode } : {}),
  };
}

function parseGoogleSso(text: string): ParsedSsoDeviceFlow {
  const urls = extractHttpsUrls(text);
  const verificationUrl =
    urls.find(
      (url) =>
        url.startsWith("https://accounts.google.com/") ||
        url.startsWith("https://www.google.com/device"),
    ) ?? urls[0];

  let userCode =
    verificationUrl !== undefined ? extractUserCodeFromUrl(verificationUrl) : undefined;
  if (userCode === undefined) {
    const codeMatch =
      /(?:enter\s+(?:the\s+)?code|user\s+code|verification\s+code)\s*[:=]\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(
        text,
      );
    if (codeMatch?.[1] !== undefined) {
      userCode = codeMatch[1].toUpperCase();
    }
  }

  return {
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
    ...(userCode !== undefined ? { userCode } : {}),
  };
}

function parseGenericSso(text: string): ParsedSsoDeviceFlow {
  const urls = extractHttpsUrls(text);
  const verificationUrl =
    urls.find((url) => /(?:device|oauth|authorize|login|sso|auth|user_code)/i.test(url)) ?? urls[0];

  let userCode =
    verificationUrl !== undefined ? extractUserCodeFromUrl(verificationUrl) : undefined;
  if (userCode === undefined) {
    const codeMatch =
      /(?:one-time\s+code|user\s+code|verification\s+code|enter\s+(?:the\s+)?code|device\s+code)\s*[:=]\s*(?:\r?\n\s*)*([A-Z0-9]{3,6}-[A-Z0-9]{3,6}|[A-Z0-9]{6,12})\b/i.exec(
        text,
      );
    if (codeMatch?.[1] !== undefined) {
      userCode = codeMatch[1].toUpperCase();
    }
  }

  return {
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
    ...(userCode !== undefined ? { userCode } : {}),
  };
}

export function parseSsoDeviceFlowOutput(
  provider: VaultCliProvider,
  idpAdapter: VaultCliSsoIdpAdapter | undefined,
  text: string,
): ParsedSsoDeviceFlow {
  const cleaned = stripAnsi(text);
  const adapter = resolveAdapter(provider, idpAdapter);
  const primary =
    adapter === "aws_sso"
      ? parseAwsSso(cleaned)
      : adapter === "github"
        ? parseGitHubSso(cleaned)
        : adapter === "google"
          ? parseGoogleSso(cleaned)
          : parseGenericSso(cleaned);

  if (primary.verificationUrl !== undefined && primary.userCode !== undefined) {
    return primary;
  }
  if (adapter === "generic") {
    return primary;
  }
  const fallback = parseGenericSso(cleaned);
  const verificationUrl = primary.verificationUrl ?? fallback.verificationUrl;
  const userCode = primary.userCode ?? fallback.userCode;
  return {
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
    ...(userCode !== undefined ? { userCode } : {}),
  };
}

export function createSsoParseState(): IncrementalSsoParseState {
  return { buffer: "" };
}

export function feedSsoOutputChunk(
  state: IncrementalSsoParseState,
  chunk: string,
  provider: VaultCliProvider,
  idpAdapter?: VaultCliSsoIdpAdapter,
): { readonly state: IncrementalSsoParseState; readonly changed: boolean } {
  const combined = state.buffer + chunk;
  const buffer =
    combined.length > MAX_PARSE_BUFFER_CHARS
      ? combined.slice(combined.length - MAX_PARSE_BUFFER_CHARS)
      : combined;
  const parsed = parseSsoDeviceFlowOutput(provider, idpAdapter, buffer);
  const nextUrl = parsed.verificationUrl ?? state.verificationUrl;
  const nextCode = parsed.userCode ?? state.userCode;
  const changed = nextUrl !== state.verificationUrl || nextCode !== state.userCode;
  return {
    state: {
      buffer,
      ...(nextUrl !== undefined ? { verificationUrl: nextUrl } : {}),
      ...(nextCode !== undefined ? { userCode: nextCode } : {}),
    },
    changed,
  };
}

export function isUrlAllowedByOrigins(url: string, allowedOrigins: ReadonlyArray<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;

  for (const allowed of allowedOrigins) {
    let allowedParsed: URL;
    try {
      allowedParsed = new URL(allowed.trim());
    } catch {
      continue;
    }
    if (allowedParsed.protocol !== "https:") continue;
    if (allowedParsed.origin === parsed.origin) {
      return true;
    }
  }
  return false;
}

const AWS_REGION_HOST_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:(?:device|portal)\.sso|oidc)\.([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com$/i,
  /^([a-z]{2}(?:-[a-z]+)+-\d+)\.signin\.aws(?:\.amazon\.com)?$/i,
];

function isOfficialAwsAuthHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower.endsWith(".awsapps.com") ||
    lower.endsWith(".amazonaws.com") ||
    lower === "signin.aws" ||
    lower.endsWith(".signin.aws") ||
    lower === "signin.aws.amazon.com" ||
    lower.endsWith(".signin.aws.amazon.com")
  );
}

/**
 * AWS IAM Identity Center portals (`*.awsapps.com`) redirect across regional AWS Sign-In
 * (`<region>.signin.aws` and `<region>.signin.aws.amazon.com`) and SSO endpoints
 * (`device.sso`, `portal.sso`, `oidc`). Expand trusted AWS companion origins automatically
 * when an `aws_sso` profile already trusts an official AWS origin.
 */
export function expandTrustedAuthOrigins(
  origins: ReadonlyArray<string>,
  idpAdapter?: VaultCliSsoIdpAdapter,
): ReadonlyArray<string> {
  if (idpAdapter !== "aws_sso") return origins;

  let hasAwsOrigin = false;
  let detectedRegion: string | null = null;
  for (const raw of origins) {
    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:") continue;
    if (isOfficialAwsAuthHost(parsed.hostname)) {
      hasAwsOrigin = true;
    }
    if (detectedRegion === null) {
      for (const pattern of AWS_REGION_HOST_PATTERNS) {
        const match = pattern.exec(parsed.hostname);
        if (match?.[1]) {
          detectedRegion = match[1].toLowerCase();
          break;
        }
      }
    }
  }

  if (!hasAwsOrigin) return origins;

  const region = detectedRegion ?? "us-east-1";
  const expanded = new Set<string>(origins);
  for (const companion of [
    `https://device.sso.${region}.amazonaws.com`,
    `https://${region}.signin.aws`,
    "https://signin.aws",
    `https://${region}.signin.aws.amazon.com`,
    "https://signin.aws.amazon.com",
    `https://portal.sso.${region}.amazonaws.com`,
    `https://oidc.${region}.amazonaws.com`,
    "https://identitycenter.amazonaws.com",
  ]) {
    expanded.add(companion);
  }
  return Array.from(expanded);
}

function hasConsecutiveTokens(args: ReadonlyArray<string>, first: string, second: string): boolean {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === first && args[i + 1] === second) {
      return true;
    }
  }
  return false;
}

function matchesConfiguredLoginArgs(
  args: ReadonlyArray<string>,
  loginArgs: ReadonlyArray<string>,
): boolean {
  if (loginArgs.length === 0 || args.length < loginArgs.length) return false;
  const positional = args.filter((arg) => !arg.startsWith("-"));
  const configuredPositional = loginArgs.filter((arg) => !arg.startsWith("-"));
  if (configuredPositional.length === 0) return false;
  if (positional.length < configuredPositional.length) return false;
  return configuredPositional.every((token, index) => positional[index] === token);
}

export function isSsoLoginInvocation(
  profile: VaultCliProfileMetadata,
  args: ReadonlyArray<string>,
): boolean {
  if (profile.sso?.authMode !== "sso_device_flow") {
    return false;
  }
  if (
    profile.sso.loginArgs !== undefined &&
    profile.sso.loginArgs.length > 0 &&
    matchesConfiguredLoginArgs(args, profile.sso.loginArgs)
  ) {
    return true;
  }

  switch (profile.provider) {
    case "aws":
      return hasConsecutiveTokens(args, "sso", "login");
    case "gh":
      return hasConsecutiveTokens(args, "auth", "login");
    case "gcloud":
      return (
        hasConsecutiveTokens(args, "auth", "login") ||
        hasConsecutiveTokens(args, "application-default", "login")
      );
    default:
      return (
        hasConsecutiveTokens(args, "sso", "login") ||
        hasConsecutiveTokens(args, "auth", "login") ||
        args[0] === "login"
      );
  }
}

export function buildSsoCliArgs(
  profile: VaultCliProfileMetadata,
  rawArgs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const args = [...rawArgs];
  if (profile.sso?.authMode !== "sso_device_flow") {
    return args;
  }
  if (
    profile.provider === "aws" &&
    hasConsecutiveTokens(args, "sso", "login") &&
    !args.includes("--no-browser") &&
    !args.includes("--use-device-code")
  ) {
    args.push("--no-browser");
  }
  if (
    profile.provider === "gcloud" &&
    (hasConsecutiveTokens(args, "auth", "login") ||
      hasConsecutiveTokens(args, "application-default", "login")) &&
    !args.includes("--no-launch-browser") &&
    !args.includes("--no-browser")
  ) {
    args.push("--no-launch-browser");
  }
  return args;
}
