import type { EnvSanitizationTier } from "@t3tools/contracts";

export interface ScrubTarget {
  readonly name: string;
  readonly value: string;
}

export interface ScrubResult {
  readonly text: string;
  readonly redactedCount: number;
}

const MIN_SCRUB_VALUE_LENGTH = 4;

const STANDARD_SENSITIVE_ENV_PATTERNS: ReadonlyArray<RegExp> = [
  /^AWS_(SECRET_ACCESS_KEY|SESSION_TOKEN|ACCESS_KEY_ID)$/i,
  /^(GH|GITHUB)_TOKEN$/i,
  /^(OPENAI|ANTHROPIC|GOOGLE|GEMINI|STRIPE|TWILIO|SENTRY|VERCEL|SUPABASE|LINEAR|NPM|PYPI|DOCKER|SLACK|DISCORD|POSTHOG|DATADOG)_.*(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH)/i,
  /(?:^|_)(SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIALS|AUTH_TOKEN|ACCESS_KEY)(?:$|_)/i,
  /^DATABASE_URL$/i,
  /^REDIS_URL$/i,
  /^T3CODE_VAULT_MASTER_KEY$/i,
];

const STRICT_ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PWD",
  "SHLVL",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
  "SystemRoot",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "PATHEXT",
  "WINDIR",
]);

const STRICT_ALLOWED_ENV_PREFIXES = ["LC_", "XDG_"];

function buildVariants(
  target: ScrubTarget,
): ReadonlyArray<{ readonly needle: string; readonly label: string }> {
  const raw = target.value;
  if (raw.length < MIN_SCRUB_VALUE_LENGTH) return [];
  const label = `[REDACTED:${target.name}]`;
  const needles = new Set<string>([raw]);
  const trimmed = raw.trim();
  if (trimmed.length >= MIN_SCRUB_VALUE_LENGTH) {
    needles.add(trimmed);
  }
  try {
    const urlEncoded = encodeURIComponent(raw);
    if (urlEncoded.length >= MIN_SCRUB_VALUE_LENGTH) needles.add(urlEncoded);
  } catch {}
  if (raw.length >= 6) {
    const b64 = Buffer.from(raw, "utf8").toString("base64");
    if (b64.length >= 8) needles.add(b64);
  }
  const jsonEscaped = raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  if (jsonEscaped.length >= MIN_SCRUB_VALUE_LENGTH) {
    needles.add(jsonEscaped);
  }
  return Array.from(needles).map((needle) => ({ needle, label }));
}

export function scrubText(input: string, targets: ReadonlyArray<ScrubTarget>): ScrubResult {
  if (input.length === 0 || targets.length === 0) {
    return { text: input, redactedCount: 0 };
  }
  const replacements = targets
    .flatMap(buildVariants)
    .toSorted((a, b) => b.needle.length - a.needle.length);

  let text = input;
  let redactedCount = 0;
  for (const { needle, label } of replacements) {
    if (!text.includes(needle)) continue;
    const parts = text.split(needle);
    redactedCount += parts.length - 1;
    text = parts.join(label);
  }
  return { text, redactedCount };
}

export function sanitizeChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  tier: EnvSanitizationTier,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key === "T3CODE_VAULT_MASTER_KEY") continue;
    if (tier === "off") {
      result[key] = value;
      continue;
    }
    if (tier === "strict") {
      if (
        STRICT_ALLOWED_ENV_KEYS.has(key) ||
        STRICT_ALLOWED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        result[key] = value;
      }
      continue;
    }
    // standard tier: keep ambient tool env, strip known credential variables
    const sensitive = STANDARD_SENSITIVE_ENV_PATTERNS.some((pattern) => pattern.test(key));
    if (!sensitive) {
      result[key] = value;
    }
  }
  return result;
}
