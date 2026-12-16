// oxlint-disable harpia/no-untranslated-copy -- CLI provider preset names are proper product brands (AWS, GitHub, Stripe, etc.).
import type { VaultCliProvider, VaultCliSsoConfig } from "@harpia/contracts";

export interface VaultCliPresetInfo {
  readonly provider: VaultCliProvider;
  readonly label: string;
  readonly binary: string;
  readonly suggestedEnvVars: ReadonlyArray<string>;
  readonly defaultSso?: VaultCliSsoConfig;
}

export const VAULT_CLI_PRESETS: ReadonlyArray<VaultCliPresetInfo> = [
  {
    provider: "aws",
    label: "AWS CLI",
    binary: "aws",
    suggestedEnvVars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION"],
    defaultSso: {
      authMode: "sso_device_flow",
      loginArgs: ["sso", "login", "--no-browser"],
      idpAdapter: "aws_sso",
      allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
    },
  },
  {
    provider: "gh",
    label: "GitHub CLI",
    binary: "gh",
    suggestedEnvVars: ["GH_TOKEN"],
    defaultSso: {
      authMode: "sso_device_flow",
      loginArgs: ["auth", "login"],
      idpAdapter: "github",
      allowedAuthOrigins: ["https://github.com"],
    },
  },
  {
    provider: "gcloud",
    label: "Google Cloud CLI",
    binary: "gcloud",
    suggestedEnvVars: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CORE_PROJECT"],
    defaultSso: {
      authMode: "sso_device_flow",
      loginArgs: ["auth", "login", "--no-launch-browser"],
      idpAdapter: "google",
      allowedAuthOrigins: ["https://accounts.google.com"],
    },
  },
  {
    provider: "sentry",
    label: "Sentry CLI",
    binary: "sentry-cli",
    suggestedEnvVars: ["SENTRY_AUTH_TOKEN", "SENTRY_ORG"],
  },
  {
    provider: "twilio",
    label: "Twilio CLI",
    binary: "twilio",
    suggestedEnvVars: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"],
  },
  {
    provider: "stripe",
    label: "Stripe CLI",
    binary: "stripe",
    suggestedEnvVars: ["STRIPE_API_KEY"],
  },
  {
    provider: "eas",
    label: "Expo / EAS CLI",
    binary: "eas",
    suggestedEnvVars: ["EXPO_TOKEN"],
  },
  {
    provider: "vercel",
    label: "Vercel CLI",
    binary: "vercel",
    suggestedEnvVars: ["VERCEL_TOKEN"],
  },
  {
    provider: "supabase",
    label: "Supabase CLI",
    binary: "supabase",
    suggestedEnvVars: ["SUPABASE_ACCESS_TOKEN"],
  },
  {
    provider: "kubectl",
    label: "Kubernetes CLI",
    binary: "kubectl",
    suggestedEnvVars: ["KUBECONFIG"],
  },
  {
    provider: "docker",
    label: "Docker CLI",
    binary: "docker",
    suggestedEnvVars: ["DOCKER_HOST"],
  },
  {
    provider: "custom",
    label: "Custom CLI",
    binary: "",
    suggestedEnvVars: [],
  },
];

export function findCliPreset(provider: VaultCliProvider): VaultCliPresetInfo {
  return (
    VAULT_CLI_PRESETS.find((item) => item.provider === provider) ??
    VAULT_CLI_PRESETS[VAULT_CLI_PRESETS.length - 1]!
  );
}

export function parseKeyValueLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (key.length > 0 && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

export function formatKeyValueLines(record: Readonly<Record<string, string>>): string {
  return Object.entries(record)
    .map(([key, val]) => `${key}=${val}`)
    .join("\n");
}

export function parseOriginLines(raw: string): Array<string> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function findInvalidHttpsOrigin(origins: ReadonlyArray<string>): string | null {
  for (const origin of origins) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "https:") return origin;
    } catch {
      return origin;
    }
  }
  return null;
}

export function parseArgTokens(raw: string): Array<string> {
  return raw
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

export function truncateCredentialId(id: string): string {
  if (id.length <= 20) return id;
  return `${id.slice(0, 10)}...${id.slice(-6)}`;
}
