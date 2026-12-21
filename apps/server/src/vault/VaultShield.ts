import type { VaultCheckShieldPathResult, VaultShieldConfig } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const DEFAULT_VAULT_SHIELD_CONFIG: VaultShieldConfig = {
  mode: "soft_scrub",
  envSanitizationTier: "standard",
  blockDotEnvReads: true,
  blockSshKeyReads: true,
  protectedPatterns: [
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    ".aws/credentials",
    ".npmrc",
    ".netrc",
    ".pypirc",
  ],
};

const SAFE_DOTENV_SUFFIXES = new Set([".example", ".sample", ".template", ".schema", ".dist"]);

function normalizeForMatch(rawPath: string): string {
  return rawPath.replaceAll("\\", "/");
}

function globToRegExp(pattern: string): RegExp | null {
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return null;
  const collapsed = trimmed
    .replaceAll("\\", "/")
    .replace(/\*{3,}/g, "**")
    .replace(/(\*\/){2,}/g, "**/");
  const escaped = collapsed
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**/", "(?:[^/]+/)*")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]");
  return new RegExp(`(?:^|/)${escaped}$`, "i");
}

function matchDotEnv(normalized: string): string | null {
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (base === ".env") return ".env";
  if (base.startsWith(".env.")) {
    const suffix = base.slice(".env".length).toLowerCase();
    if (SAFE_DOTENV_SUFFIXES.has(suffix)) return null;
    return ".env.*";
  }
  return null;
}

function matchSshKey(normalized: string): string | null {
  const lower = normalized.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (
    lower.includes("/.ssh/") &&
    !base.endsWith(".pub") &&
    base !== "known_hosts" &&
    base !== "config"
  ) {
    return "~/.ssh/*";
  }
  if (/^id_(rsa|ed25519|ecdsa|dsa)$/.test(base)) {
    return base;
  }
  return null;
}

function matchProtectedPath(normalized: string, config: VaultShieldConfig): string | null {
  // Always guard the server's own vault files and atomic temp files regardless of custom patterns.
  if (/(?:^|\/)secrets\/vault-[^/]+\.bin(?:\.[^/]+\.tmp)?$/i.test(normalized)) {
    return "vault-storage";
  }
  if (config.blockDotEnvReads) {
    const dotEnv = matchDotEnv(normalized);
    if (dotEnv !== null) return dotEnv;
  }
  if (config.blockSshKeyReads) {
    const ssh = matchSshKey(normalized);
    if (ssh !== null) return ssh;
  }
  for (const pattern of config.protectedPatterns) {
    const regex = globToRegExp(pattern);
    if (regex !== null && regex.test(normalized)) {
      return pattern;
    }
  }
  return null;
}

export const evaluateShieldPath = Effect.fn("VaultShield.evaluateShieldPath")(function* (input: {
  readonly targetPath: string;
  readonly operation: "read" | "write" | "copy" | "move" | "delete";
  readonly config: VaultShieldConfig;
  readonly hasActiveGrant: boolean;
}) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;

  if (input.config.mode === "off") {
    return {
      allowed: true,
      matchedRule: null,
      reason: null,
      mode: input.config.mode,
    } satisfies VaultCheckShieldPathResult;
  }

  const resolved = path.resolve(input.targetPath);
  const real = yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));

  const matched =
    matchProtectedPath(normalizeForMatch(resolved), input.config) ??
    matchProtectedPath(normalizeForMatch(real), input.config);

  if (matched === null) {
    return {
      allowed: true,
      matchedRule: null,
      reason: null,
      mode: input.config.mode,
    } satisfies VaultCheckShieldPathResult;
  }

  if (input.hasActiveGrant) {
    return {
      allowed: true,
      matchedRule: matched,
      reason: "Allowed via active temporary vault grant.",
      mode: input.config.mode,
    } satisfies VaultCheckShieldPathResult;
  }

  return {
    allowed: false,
    matchedRule: matched,
    reason: `Secret Shield (${input.config.mode}) blocked ${input.operation} on '${input.targetPath}' (matched '${matched}'). Use harpia secrets/cli or grant temporary access in Settings -> Secrets.`,
    mode: input.config.mode,
  } satisfies VaultCheckShieldPathResult;
});
