import {
  type VaultCliProfileMetadata,
  type VaultCliProvider,
  type VaultCliSsoConfig,
  type VaultDiscoveredLocalCli,
  type VaultDiscoverLocalClisResult,
  type VaultLocalCliAuthStatus,
  VaultProfileSlug,
} from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandTrustedAuthOrigins } from "./VaultSsoParsers.ts";

export interface DiscoverLocalClisOptions {
  readonly existingProfiles: ReadonlyArray<VaultCliProfileMetadata>;
  readonly homeDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly nowMs?: number | undefined;
}

const MAX_CONFIG_BYTES = 512 * 1024;
const JsonRecordSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonRecordOption = Schema.decodeUnknownOption(JsonRecordSchema);

function parseJsonRecord(text: string): Record<string, unknown> | null {
  return Option.getOrNull(decodeJsonRecordOption(text));
}

function resolveHomeDir(
  path: Path.Path,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const direct = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (direct && direct.length > 0) return direct;
  const drive = env.HOMEDRIVE?.trim();
  const homePath = env.HOMEPATH?.trim();
  if (drive && homePath) return path.join(drive, homePath);
  return null;
}

function xdgConfigDir(
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  subdir: string,
): string {
  if (platform === "win32" && env.APPDATA?.trim()) {
    return path.join(env.APPDATA.trim(), subdir);
  }
  const base = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
  return path.join(base, subdir);
}

function toProfileSlug(raw: string, fallback: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/-+$/, "")
    .slice(0, 64);
  return normalized.length > 0 ? normalized : fallback;
}

function allocateUniqueSlug(
  desired: string,
  used: Set<string>,
  fallback: string,
): VaultProfileSlug {
  const base = toProfileSlug(desired, fallback);
  if (!used.has(base)) {
    used.add(base);
    return VaultProfileSlug.make(base);
  }
  for (let i = 2; i < 100; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return VaultProfileSlug.make(candidate);
    }
  }
  const fallbackCandidate = `${base.slice(0, 56)}-${used.size + 1}`;
  used.add(fallbackCandidate);
  return VaultProfileSlug.make(fallbackCandidate);
}

function extractHttpsOrigin(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function isValidHttpsUrl(rawUrl: string | undefined): rawUrl is string {
  return extractHttpsOrigin(rawUrl) !== null;
}

function extractFlagValue(args: ReadonlyArray<string>, flag: string): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === flag && typeof args[i + 1] === "string") {
      return args[i + 1]!.trim();
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
  }
  return null;
}

const readTextIfExists = Effect.fn("VaultLocalCliDiscovery.readTextIfExists")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
): Effect.fn.Return<string | null> {
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return null;
  const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null || stat.type !== "File" || Number(stat.size) > MAX_CONFIG_BYTES) {
    return null;
  }
  return yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
});

function fileExists(fs: FileSystem.FileSystem, filePath: string): Effect.Effect<boolean> {
  return fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
}

interface IniSection {
  readonly header: string;
  readonly entries: Record<string, string>;
}

function parseIniSections(content: string, allowedKeys?: ReadonlySet<string>): Array<IniSection> {
  const sections: Array<IniSection> = [];
  let current: { header: string; entries: Record<string, string> } | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const header = trimmed.slice(1, -1).trim();
      if (header.length > 0) {
        current = { header, entries: {} };
        sections.push(current);
      }
      continue;
    }
    if (current === null) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    if (allowedKeys !== undefined && !allowedKeys.has(key)) continue;
    const value = trimmed.slice(eqIdx + 1).trim();
    if (value.length > 0) {
      current.entries[key] = value;
    }
  }
  return sections;
}

const AWS_SAFE_CONFIG_KEYS = new Set([
  "sso_start_url",
  "sso_region",
  "sso_session",
  "sso_account_id",
  "sso_role_name",
  "region",
]);

function normalizeUrlForCompare(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

function isAwsRegion(raw: string | undefined): raw is string {
  return typeof raw === "string" && /^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(raw.trim());
}

function parseAwsProfileHeader(
  header: string,
): { kind: "profile" | "sso-session"; name: string } | null {
  if (header === "default") return { kind: "profile", name: "default" };
  if (header.startsWith("profile ")) {
    const name = header
      .slice("profile ".length)
      .trim()
      .replace(/^["']|["']$/g, "");
    return name.length > 0 ? { kind: "profile", name } : null;
  }
  if (header.startsWith("sso-session ")) {
    const name = header
      .slice("sso-session ".length)
      .trim()
      .replace(/^["']|["']$/g, "");
    return name.length > 0 ? { kind: "sso-session", name } : null;
  }
  return null;
}

function findAwsProfileInExisting(
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  awsProfileName: string,
): boolean {
  for (const profile of existingProfiles) {
    if (profile.provider !== "aws") continue;
    const targetFromExtra = extractFlagValue(profile.extraArgs, "--profile");
    const targetFromSso = extractFlagValue(profile.sso?.loginArgs ?? [], "--profile");
    const target = targetFromExtra ?? targetFromSso ?? "default";
    if (target === awsProfileName) return true;
  }
  return false;
}

const readAwsSsoCacheStatus = Effect.fn("VaultLocalCliDiscovery.readAwsSsoCacheStatus")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  cacheDir: string,
  nowMs: number,
): Effect.fn.Return<Map<string, "logged_in" | "expired">> {
  const statuses = new Map<string, "logged_in" | "expired">();
  const exists = yield* fileExists(fs, cacheDir);
  if (!exists) return statuses;
  const entries = yield* fs
    .readDirectory(cacheDir)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const text = yield* readTextIfExists(fs, path.join(cacheDir, entry));
    if (text === null) continue;
    const parsed = parseJsonRecord(text);
    if (parsed === null) continue;
    const startUrl = typeof parsed.startUrl === "string" ? parsed.startUrl.trim() : "";
    const expiresAt = typeof parsed.expiresAt === "string" ? parsed.expiresAt.trim() : "";
    if (!startUrl || !expiresAt) continue;
    const key = normalizeUrlForCompare(startUrl);
    const expiresMs = Date.parse(expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
      statuses.set(key, "logged_in");
    } else if (statuses.get(key) !== "logged_in") {
      statuses.set(key, "expired");
    }
  }
  return statuses;
});

const discoverAwsClis = Effect.fn("VaultLocalCliDiscovery.discoverAwsClis")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
  nowMs: number,
): Effect.fn.Return<Array<VaultDiscoveredLocalCli>> {
  const awsDir = path.join(homeDir, ".aws");
  const configPath = env.AWS_CONFIG_FILE?.trim() || path.join(awsDir, "config");
  const credentialsPath =
    env.AWS_SHARED_CREDENTIALS_FILE?.trim() || path.join(awsDir, "credentials");
  const cacheDir = env.AWS_SSO_CACHE_DIR?.trim() || path.join(awsDir, "sso", "cache");

  const [configText, credentialsText, ssoCache] = yield* Effect.all([
    readTextIfExists(fs, configPath),
    readTextIfExists(fs, credentialsPath),
    readAwsSsoCacheStatus(fs, path, cacheDir, nowMs),
  ]);

  const ssoSessions = new Map<string, Record<string, string>>();
  const configProfiles = new Map<string, Record<string, string>>();

  if (configText !== null) {
    for (const section of parseIniSections(configText, AWS_SAFE_CONFIG_KEYS)) {
      const parsed = parseAwsProfileHeader(section.header);
      if (parsed === null) continue;
      if (parsed.kind === "sso-session") {
        ssoSessions.set(parsed.name, section.entries);
      } else {
        configProfiles.set(parsed.name, section.entries);
      }
    }
  }

  // Only read section headers from ~/.aws/credentials; never inspect key values.
  const credentialProfileNames = new Set<string>();
  if (credentialsText !== null) {
    for (const section of parseIniSections(credentialsText, new Set())) {
      const name = section.header.trim();
      if (name.length > 0) {
        credentialProfileNames.add(name);
      }
    }
  }

  const allProfileNames = new Set<string>([
    ...configProfiles.keys(),
    ...credentialProfileNames.values(),
  ]);
  const results: Array<VaultDiscoveredLocalCli> = [];

  for (const profileName of allProfileNames) {
    const cfg = configProfiles.get(profileName) ?? {};
    const linkedSession = cfg.sso_session ? ssoSessions.get(cfg.sso_session) : undefined;
    const ssoStartUrl = cfg.sso_start_url ?? linkedSession?.sso_start_url;
    const rawSsoRegion = cfg.sso_region ?? linkedSession?.sso_region ?? cfg.region;
    const ssoRegion = isAwsRegion(rawSsoRegion) ? rawSsoRegion.trim() : "us-east-1";
    const isSso = Boolean(ssoStartUrl || cfg.sso_session || cfg.sso_account_id);
    const hasStaticCreds = credentialProfileNames.has(profileName);

    const extraArgs = profileName === "default" ? [] : ["--profile", profileName];
    const desiredSlug = profileName === "default" ? "aws" : `aws-${profileName}`;
    const suggestedName = allocateUniqueSlug(desiredSlug, usedSlugs, "aws");
    const alreadyImported = findAwsProfileInExisting(existingProfiles, profileName);

    let authStatus: VaultLocalCliAuthStatus = "configured";
    let sso: VaultCliSsoConfig | undefined;
    const detailParts: Array<string> = [];

    if (isSso) {
      const portalOrigin = extractHttpsOrigin(ssoStartUrl);
      const baseOrigins = new Set<string>([`https://device.sso.${ssoRegion}.amazonaws.com`]);
      if (portalOrigin !== null) {
        baseOrigins.add(portalOrigin);
      }
      const origins = expandTrustedAuthOrigins(Array.from(baseOrigins), "aws_sso");
      sso = {
        authMode: "sso_device_flow",
        loginArgs: ["sso", "login", "--no-browser"],
        idpAdapter: "aws_sso",
        allowedAuthOrigins: [...origins],
        ...(isValidHttpsUrl(ssoStartUrl) ? { registrationUrl: ssoStartUrl.trim() } : {}),
      };
      if (ssoStartUrl) {
        const cached = ssoCache.get(normalizeUrlForCompare(ssoStartUrl));
        if (cached !== undefined) {
          authStatus = cached;
        }
      }
      if (cfg.sso_account_id) detailParts.push(cfg.sso_account_id);
      if (cfg.sso_role_name) detailParts.push(cfg.sso_role_name);
      detailParts.push(ssoRegion);
    } else {
      authStatus = hasStaticCreds ? "logged_in" : "configured";
      sso = {
        authMode: "none",
        allowedAuthOrigins: [],
      };
      if (cfg.region) detailParts.push(cfg.region);
    }

    results.push({
      id: `aws:${profileName}`,
      provider: "aws",
      binary: "aws",
      suggestedName,
      displayLabel: profileName === "default" ? "AWS CLI (default)" : `AWS CLI (${profileName})`,
      ...(detailParts.length > 0 ? { accountLabel: detailParts.join(" · ") } : {}),
      authStatus,
      alreadyImported,
      extraArgs,
      sso,
      description: isSso
        ? `Imported AWS SSO profile (${profileName})`
        : `Imported AWS CLI profile (${profileName})`,
    });
  }

  return results;
});

function hasExistingProvider(
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  provider: VaultCliProvider,
  suggestedName?: string,
): boolean {
  return existingProfiles.some(
    (profile) =>
      profile.provider === provider &&
      (suggestedName === undefined || profile.name.toLowerCase() === suggestedName.toLowerCase()),
  );
}

const discoverGhClis = Effect.fn("VaultLocalCliDiscovery.discoverGhClis")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<Array<VaultDiscoveredLocalCli>> {
  const ghDir = env.GH_CONFIG_DIR?.trim() || xdgConfigDir(path, homeDir, env, platform, "gh");
  const hostsText = yield* readTextIfExists(fs, path.join(ghDir, "hosts.yml"));
  if (hostsText === null) return [];

  const hosts: Array<{ host: string; user?: string }> = [];
  let current: { host: string; user?: string } | null = null;
  for (const rawLine of hostsText.split(/\r?\n/)) {
    if (rawLine.trim().length === 0 || rawLine.trim().startsWith("#")) continue;
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t") && rawLine.trim().endsWith(":")) {
      const host = rawLine.trim().slice(0, -1).trim();
      if (host.length > 0 && /^[a-zA-Z0-9.-]+$/.test(host)) {
        current = { host };
        hosts.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (current !== null) {
      const match = /^\s+user:\s*(.+)$/.exec(rawLine);
      if (match?.[1]) {
        const user = match[1].trim().replace(/^["']|["']$/g, "");
        if (user.length > 0) current.user = user;
      }
    }
  }

  return hosts.map(({ host, user }) => {
    const isDefaultHost = host === "github.com";
    const desiredSlug = isDefaultHost ? "gh" : `gh-${host.split(".")[0] ?? host}`;
    const suggestedName = allocateUniqueSlug(desiredSlug, usedSlugs, "gh");
    const origin = `https://${host}`;
    return {
      id: `gh:${host}`,
      provider: "gh" as const,
      binary: "gh",
      suggestedName,
      displayLabel: isDefaultHost ? "GitHub CLI" : `GitHub CLI (${host})`,
      ...(user ? { accountLabel: `${user} @ ${host}` } : { accountLabel: host }),
      authStatus: "logged_in" as const,
      alreadyImported: existingProfiles.some((profile) => {
        if (profile.provider !== "gh") return false;
        const targetHost = extractFlagValue(profile.sso?.loginArgs ?? [], "--hostname");
        if (targetHost !== null) return targetHost.toLowerCase() === host.toLowerCase();
        if (profile.sso?.allowedAuthOrigins.includes(origin)) return true;
        return isDefaultHost || profile.name.toLowerCase() === desiredSlug.toLowerCase();
      }),
      extraArgs: [],
      sso: {
        authMode: "sso_device_flow" as const,
        loginArgs: isDefaultHost ? ["auth", "login"] : ["auth", "login", "--hostname", host],
        idpAdapter: "github" as const,
        allowedAuthOrigins: [origin],
        registrationUrl: `${origin}/settings/security`,
      },
      description: user
        ? `Imported GitHub CLI session (${user} @ ${host})`
        : `Imported GitHub CLI session (${host})`,
    };
  });
});

const discoverGcloudCli = Effect.fn("VaultLocalCliDiscovery.discoverGcloudCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const gcloudDir =
    env.CLOUDSDK_CONFIG?.trim() || xdgConfigDir(path, homeDir, env, platform, "gcloud");
  const rawActiveConfig = (yield* readTextIfExists(
    fs,
    path.join(gcloudDir, "active_config"),
  ))?.trim();
  const activeConfigName =
    rawActiveConfig && /^[a-zA-Z0-9._-]+$/.test(rawActiveConfig) ? rawActiveConfig : "default";
  const configPath = path.join(gcloudDir, "configurations", `config_${activeConfigName}`);
  const [configText, hasCredDb, hasAdc] = yield* Effect.all([
    readTextIfExists(fs, configPath),
    fileExists(fs, path.join(gcloudDir, "credentials.db")),
    fileExists(fs, path.join(gcloudDir, "application_default_credentials.json")),
  ]);

  if (configText === null && !hasCredDb && !hasAdc) return null;

  let account: string | undefined;
  let project: string | undefined;
  if (configText !== null) {
    const core = parseIniSections(configText, new Set(["account", "project"])).find(
      (section) => section.header === "core",
    );
    account = core?.entries.account;
    project = core?.entries.project;
  }
  if (!account && !project && !hasCredDb && !hasAdc) return null;

  const detail = [account, project].filter((part): part is string => Boolean(part)).join(" · ");
  const suggestedName = allocateUniqueSlug("gcloud", usedSlugs, "gcloud");
  return {
    id: `gcloud:${activeConfigName}`,
    provider: "gcloud",
    binary: "gcloud",
    suggestedName,
    displayLabel: "Google Cloud CLI",
    ...(detail.length > 0 ? { accountLabel: detail } : {}),
    authStatus: hasCredDb || hasAdc ? "logged_in" : "configured",
    alreadyImported: hasExistingProvider(existingProfiles, "gcloud"),
    extraArgs: [],
    sso: {
      authMode: "sso_device_flow",
      loginArgs: ["auth", "login", "--no-launch-browser"],
      idpAdapter: "google",
      allowedAuthOrigins: ["https://accounts.google.com"],
      registrationUrl: "https://myaccount.google.com/security",
    },
    description: detail
      ? `Imported Google Cloud CLI (${detail})`
      : "Imported Google Cloud CLI configuration",
  };
});

const discoverKubectlCli = Effect.fn("VaultLocalCliDiscovery.discoverKubectlCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const rawKubeconfig = env.KUBECONFIG?.trim();
  const firstKubeconfig = rawKubeconfig
    ? rawKubeconfig
        .split(platform === "win32" ? ";" : ":")
        .map((item) => item.trim())
        .find((item) => item.length > 0)
    : undefined;
  const kubePath = firstKubeconfig || path.join(homeDir, ".kube", "config");
  const text = yield* readTextIfExists(fs, kubePath);
  if (text === null) return null;

  const match = /^current-context:\s*(.+)$/m.exec(text);
  const currentContext = match?.[1]?.trim().replace(/^["']|["']$/g, "");
  const suggestedName = allocateUniqueSlug("kubectl", usedSlugs, "kubectl");
  return {
    id: "kubectl:default",
    provider: "kubectl",
    binary: "kubectl",
    suggestedName,
    displayLabel: "Kubernetes CLI (kubectl)",
    ...(currentContext ? { accountLabel: currentContext } : {}),
    authStatus: "configured",
    alreadyImported: hasExistingProvider(existingProfiles, "kubectl"),
    extraArgs: [],
    description: currentContext
      ? `Imported kubectl context (${currentContext})`
      : "Imported local kubeconfig",
  };
});

const discoverDockerCli = Effect.fn("VaultLocalCliDiscovery.discoverDockerCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const dockerDir = env.DOCKER_CONFIG?.trim() || path.join(homeDir, ".docker");
  const text = yield* readTextIfExists(fs, path.join(dockerDir, "config.json"));
  if (text === null) return null;
  const parsed = parseJsonRecord(text);
  if (parsed === null) return null;
  const auths =
    parsed.auths && typeof parsed.auths === "object" && !Array.isArray(parsed.auths)
      ? Object.keys(parsed.auths as Record<string, unknown>).filter((key) => key.trim().length > 0)
      : [];
  const credsStore = typeof parsed.credsStore === "string" ? parsed.credsStore.trim() : "";
  if (auths.length === 0 && credsStore.length === 0) return null;
  const accountLabel =
    auths.length > 0
      ? auths.slice(0, 2).join(", ") + (auths.length > 2 ? ` +${auths.length - 2}` : "")
      : `credsStore: ${credsStore}`;
  const suggestedName = allocateUniqueSlug("docker", usedSlugs, "docker");
  return {
    id: "docker:default",
    provider: "docker",
    binary: "docker",
    suggestedName,
    displayLabel: "Docker CLI",
    accountLabel,
    authStatus: "logged_in",
    alreadyImported: hasExistingProvider(existingProfiles, "docker"),
    extraArgs: [],
    description: `Imported Docker CLI (${accountLabel})`,
  };
});

const discoverStripeCli = Effect.fn("VaultLocalCliDiscovery.discoverStripeCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const stripeDir = xdgConfigDir(path, homeDir, env, platform, "stripe");
  const text = yield* readTextIfExists(fs, path.join(stripeDir, "config.toml"));
  if (text === null) return null;
  const sections = parseIniSections(text, new Set()).map((s) => s.header);
  if (sections.length === 0) return null;
  const suggestedName = allocateUniqueSlug("stripe", usedSlugs, "stripe");
  return {
    id: "stripe:default",
    provider: "stripe",
    binary: "stripe",
    suggestedName,
    displayLabel: "Stripe CLI",
    accountLabel: sections.slice(0, 2).join(", "),
    authStatus: "logged_in",
    alreadyImported: hasExistingProvider(existingProfiles, "stripe"),
    extraArgs: [],
    description: "Imported Stripe CLI configuration",
  };
});

const discoverVercelCli = Effect.fn("VaultLocalCliDiscovery.discoverVercelCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const authPath =
    platform === "darwin"
      ? path.join(homeDir, "Library", "Application Support", "com.vercel.cli", "auth.json")
      : platform === "win32" && env.APPDATA?.trim()
        ? path.join(env.APPDATA.trim(), "com.vercel.cli", "Data", "auth.json")
        : path.join(
            env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share"),
            "com.vercel.cli",
            "auth.json",
          );
  const text = yield* readTextIfExists(fs, authPath);
  if (text === null) return null;
  const parsed = parseJsonRecord(text);
  if (parsed === null || typeof parsed.token !== "string" || parsed.token.trim().length === 0) {
    return null;
  }
  const suggestedName = allocateUniqueSlug("vercel", usedSlugs, "vercel");
  return {
    id: "vercel:default",
    provider: "vercel",
    binary: "vercel",
    suggestedName,
    displayLabel: "Vercel CLI",
    authStatus: "logged_in",
    alreadyImported: hasExistingProvider(existingProfiles, "vercel"),
    extraArgs: [],
    description: "Imported Vercel CLI session",
  };
});

const discoverEasCli = Effect.fn("VaultLocalCliDiscovery.discoverEasCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const expoDir = env.EXPO_HOME?.trim() || path.join(homeDir, ".expo");
  const text = yield* readTextIfExists(fs, path.join(expoDir, "state.json"));
  if (text === null) return null;
  const parsed = parseJsonRecord(text);
  if (parsed === null) return null;
  const auth =
    parsed.auth && typeof parsed.auth === "object" && !Array.isArray(parsed.auth)
      ? (parsed.auth as Record<string, unknown>)
      : null;
  if (auth === null) return null;
  const username = typeof auth.username === "string" ? auth.username.trim() : "";
  const hasSession = typeof auth.sessionSecret === "string" && auth.sessionSecret.trim().length > 0;
  if (!username && !hasSession) return null;
  const suggestedName = allocateUniqueSlug("eas", usedSlugs, "eas");
  return {
    id: "eas:default",
    provider: "eas",
    binary: "eas",
    suggestedName,
    displayLabel: "Expo / EAS CLI",
    ...(username ? { accountLabel: username } : {}),
    authStatus: "logged_in",
    alreadyImported: hasExistingProvider(existingProfiles, "eas"),
    extraArgs: [],
    description: username ? `Imported Expo / EAS CLI (${username})` : "Imported Expo / EAS CLI",
  };
});

const discoverSentryCli = Effect.fn("VaultLocalCliDiscovery.discoverSentryCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const sentryDir = xdgConfigDir(path, homeDir, env, platform, "sentry");
  const [hasRc, hasDb] = yield* Effect.all([
    fileExists(fs, path.join(homeDir, ".sentryclirc")),
    fileExists(fs, path.join(sentryDir, "cli.db")),
  ]);
  if (!hasRc && !hasDb) return null;
  const suggestedName = allocateUniqueSlug("sentry", usedSlugs, "sentry");
  return {
    id: "sentry:default",
    provider: "sentry",
    binary: "sentry-cli",
    suggestedName,
    displayLabel: "Sentry CLI",
    authStatus: "logged_in",
    alreadyImported: hasExistingProvider(existingProfiles, "sentry"),
    extraArgs: [],
    description: "Imported Sentry CLI configuration",
  };
});

const discoverTwilioCli = Effect.fn("VaultLocalCliDiscovery.discoverTwilioCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const twilioDir = env.TWILIO_CONFIG_DIR?.trim() || path.join(homeDir, ".twilio-cli");
  const text = yield* readTextIfExists(fs, path.join(twilioDir, "config.json"));
  if (text === null) return null;
  const parsed = parseJsonRecord(text);
  if (parsed === null) return null;
  const activeProject = typeof parsed.activeProject === "string" ? parsed.activeProject.trim() : "";
  const projects =
    parsed.projects && typeof parsed.projects === "object" && !Array.isArray(parsed.projects)
      ? Object.keys(parsed.projects as Record<string, unknown>)
      : [];
  if (!activeProject && projects.length === 0) return null;
  const label = activeProject || projects[0];
  const suggestedName = allocateUniqueSlug("twilio", usedSlugs, "twilio");
  return {
    id: "twilio:default",
    provider: "twilio",
    binary: "twilio",
    suggestedName,
    displayLabel: "Twilio CLI",
    ...(label ? { accountLabel: label } : {}),
    authStatus: "logged_in",
    alreadyImported: hasExistingProvider(existingProfiles, "twilio"),
    extraArgs: [],
    description: label ? `Imported Twilio CLI (${label})` : "Imported Twilio CLI configuration",
  };
});

const discoverSupabaseCli = Effect.fn("VaultLocalCliDiscovery.discoverSupabaseCli")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  existingProfiles: ReadonlyArray<VaultCliProfileMetadata>,
  usedSlugs: Set<string>,
): Effect.fn.Return<VaultDiscoveredLocalCli | null> {
  const configDir = xdgConfigDir(path, homeDir, env, platform, "supabase");
  const [hasHomeToken, hasConfigToken] = yield* Effect.all([
    fileExists(fs, path.join(homeDir, ".supabase", "access-token")),
    fileExists(fs, path.join(configDir, "access-token")),
  ]);
  if (!hasHomeToken && !hasConfigToken) return null;
  const suggestedName = allocateUniqueSlug("supabase", usedSlugs, "supabase");
  return {
    id: "supabase:default",
    provider: "supabase",
    binary: "supabase",
    suggestedName,
    displayLabel: "Supabase CLI",
    authStatus: "logged_in",
    alreadyImported: hasExistingProvider(existingProfiles, "supabase"),
    extraArgs: [],
    description: "Imported Supabase CLI session",
  };
});

export const discoverLocalClis = Effect.fn("VaultLocalCliDiscovery.discoverLocalClis")(function* (
  options: DiscoverLocalClisOptions,
): Effect.fn.Return<VaultDiscoverLocalClisResult, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = options.env ?? process.env;
  const platform = options.platform ?? (yield* HostProcess.Platform);
  const nowMs = options.nowMs ?? (yield* Clock.currentTimeMillis);
  const homeDir =
    options.homeDir ?? (yield* HostProcess.HomeDirectory) ?? resolveHomeDir(path, env);
  const scannedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));

  if (!homeDir) {
    return {
      clis: [],
      scannedAt,
    };
  }

  const usedSlugs = new Set<string>(
    options.existingProfiles.map((profile) => profile.name.toLowerCase()),
  );

  const aws = yield* discoverAwsClis(
    fs,
    path,
    homeDir,
    env,
    options.existingProfiles,
    usedSlugs,
    nowMs,
  );
  const gh = yield* discoverGhClis(
    fs,
    path,
    homeDir,
    env,
    platform,
    options.existingProfiles,
    usedSlugs,
  );
  const singleProviders = yield* Effect.all([
    discoverGcloudCli(fs, path, homeDir, env, platform, options.existingProfiles, usedSlugs),
    discoverKubectlCli(fs, path, homeDir, env, platform, options.existingProfiles, usedSlugs),
    discoverDockerCli(fs, path, homeDir, env, options.existingProfiles, usedSlugs),
    discoverStripeCli(fs, path, homeDir, env, platform, options.existingProfiles, usedSlugs),
    discoverVercelCli(fs, path, homeDir, env, platform, options.existingProfiles, usedSlugs),
    discoverEasCli(fs, path, homeDir, env, options.existingProfiles, usedSlugs),
    discoverSentryCli(fs, path, homeDir, env, platform, options.existingProfiles, usedSlugs),
    discoverTwilioCli(fs, path, homeDir, env, options.existingProfiles, usedSlugs),
    discoverSupabaseCli(fs, path, homeDir, env, platform, options.existingProfiles, usedSlugs),
  ]);

  const clis: Array<VaultDiscoveredLocalCli> = [
    ...aws,
    ...gh,
    ...singleProviders.filter((item): item is VaultDiscoveredLocalCli => item !== null),
  ];

  return {
    clis,
    scannedAt,
  };
});
