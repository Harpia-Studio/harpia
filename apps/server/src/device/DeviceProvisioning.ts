import {
  ANDROID_AVD_NAME_PATTERN,
  DeviceActionUnavailableError,
  type DeviceCreateOptionRuntime,
  DeviceOperationError,
  type DevicePlatform,
} from "@harpia/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { DeviceHostReady, HostDevice } from "./DeviceHost.ts";

const SAFE_AVD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_ANDROID_RUNTIME = /^system-images;[A-Za-z0-9._-]+;[A-Za-z0-9._-]+;[A-Za-z0-9._-]+$/;
const SAFE_ANDROID_DEVICE_TYPE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;

const isSafeAvdName = (name: string) =>
  ANDROID_AVD_NAME_PATTERN.test(name) && SAFE_AVD_NAME.test(name) && !name.includes("..");

const isSafeAndroidRuntime = (runtime: string) =>
  SAFE_ANDROID_RUNTIME.test(runtime) && !runtime.includes("..");

const isSafeAndroidDeviceType = (deviceType: string) =>
  SAFE_ANDROID_DEVICE_TYPE.test(deviceType) && !deviceType.includes("..");

const PROVISION_TIMEOUT_MS = Duration.toMillis(Duration.minutes(2));
const OPTIONS_TIMEOUT_MS = Duration.toMillis(Duration.seconds(30));

const AndroidOptionsPayload = Schema.Struct({
  runtimes: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      label: Schema.String,
      models: Schema.Array(
        Schema.Struct({
          value: Schema.String,
          label: Schema.String,
          supported: Schema.Boolean,
        }),
      ),
    }),
  ),
});
const decodeAndroidOptions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AndroidOptionsPayload),
);

const AndroidCreatePayload = Schema.Struct({
  name: Schema.String,
  runtime: Schema.optional(Schema.String),
  deviceType: Schema.optional(Schema.String),
  sourceAvdName: Schema.optional(Schema.String),
});
const encodeAndroidCreatePayload = Schema.encodeUnknownEffect(
  Schema.fromJsonString(AndroidCreatePayload),
);

const AndroidCreateErrorCode = Schema.Literals([
  "runtime_missing",
  "runtime_not_found",
  "device_type_not_found",
  "emulator_tooling_missing",
  "command_failed",
]);

const AndroidCreateResult = Schema.Struct({
  ok: Schema.Boolean,
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  errorCode: Schema.optional(AndroidCreateErrorCode),
  error: Schema.optional(Schema.String),
});
const decodeAndroidCreateResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AndroidCreateResult),
);

const AndroidDeleteResult = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
const decodeAndroidDeleteResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AndroidDeleteResult),
);

const SimctlDevicesJson = Schema.Struct({
  devices: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        udid: Schema.String,
        name: Schema.String,
        deviceTypeIdentifier: Schema.optional(Schema.String),
        isAvailable: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
});
const decodeSimctlDevices = Schema.decodeUnknownEffect(Schema.fromJsonString(SimctlDevicesJson));

const SimctlRuntimesJson = Schema.Struct({
  runtimes: Schema.Array(
    Schema.Struct({
      identifier: Schema.String,
      name: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
      platform: Schema.optional(Schema.String),
      isAvailable: Schema.optional(Schema.Boolean),
      supportedDeviceTypes: Schema.optional(
        Schema.Array(
          Schema.Struct({
            identifier: Schema.String,
            name: Schema.String,
          }),
        ),
      ),
    }),
  ),
});
const decodeSimctlRuntimes = Schema.decodeUnknownEffect(Schema.fromJsonString(SimctlRuntimesJson));

const ANDROID_COMMON_HELPERS = String.raw`
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const isWin = process.platform === "win32";
const existsFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const existsDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function resolveSdkRoot() {
  const home = os.homedir();
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(home, "Library", "Android", "sdk"),
    path.join(home, "Android", "Sdk"),
    path.join(home, "Android", "sdk"),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Android", "Sdk") : null,
  ].filter(Boolean);
  for (const root of candidates) {
    if (existsDir(root)) return root;
  }
  return null;
}

function resolveJavaEnv() {
  const env = { ...process.env };
  if (env.JAVA_HOME && env.JAVA_HOME.trim()) return env;
  const javaBin = isWin ? "java.exe" : "java";
  const pathKey = isWin ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH") : "PATH";
  // macOS always ships a /usr/bin/java stub that exits non-zero without a JDK, so probe execution.
  const javaCheck = spawnSync(javaBin, ["-version"], { env, stdio: "ignore", timeout: 5000 });
  if (javaCheck.status === 0) return env;
  const home = os.homedir();
  const jbrCandidates = isWin
    ? [
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "Android", "Android Studio", "jbr") : null,
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Android Studio", "jbr") : null,
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
          path.join(home, "Applications", "Android Studio.app", "Contents", "jbr", "Contents", "Home"),
        ]
      : [
          path.join(home, ".local", "opt", "android-studio", "jbr"),
          "/opt/android-studio/jbr",
          "/usr/local/android-studio/jbr",
        ];
  for (const candidate of jbrCandidates.filter(Boolean)) {
    if (existsFile(path.join(candidate, "bin", javaBin))) {
      env.JAVA_HOME = candidate;
      env[pathKey] = path.join(candidate, "bin") + (isWin ? ";" : ":") + (env[pathKey] || "");
      break;
    }
  }
  return env;
}

function resolveAvdmanager(sdkRoot) {
  const bin = isWin ? "avdmanager.bat" : "avdmanager";
  if (sdkRoot) {
    const latest = path.join(sdkRoot, "cmdline-tools", "latest", "bin", bin);
    if (existsFile(latest)) return latest;
    const cmdlineDir = path.join(sdkRoot, "cmdline-tools");
    if (existsDir(cmdlineDir)) {
      for (const entry of fs.readdirSync(cmdlineDir).sort().reverse()) {
        const candidate = path.join(cmdlineDir, entry, "bin", bin);
        if (existsFile(candidate)) return candidate;
      }
    }
  }
  return bin;
}

const UNSAFE_WIN_BATCH = /[&|<>()%!^"\r\n]|\\$/;

function runAvdmanager(avdmanager, args, stdin) {
  const env = resolveJavaEnv();
  if (isWin && /\.(bat|cmd)$/i.test(avdmanager)) {
    for (const token of [avdmanager, ...args]) {
      if (UNSAFE_WIN_BATCH.test(token)) {
        return { status: 1, stdout: "", stderr: "Refusing unsafe Windows batch argument." };
      }
    }
    const quote = (value) => (/^[\w./:\\-]+$/.test(value) ? value : '"' + value + '"');
    const cmdLine = '"' + [avdmanager, ...args].map(quote).join(" ") + '"';
    return spawnSync(env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
      shell: false,
      windowsVerbatimArguments: true,
      encoding: "utf8",
      input: stdin,
      timeout: 90000,
      env,
    });
  }
  return spawnSync(avdmanager, args, {
    encoding: "utf8",
    input: stdin,
    timeout: 90000,
    env,
  });
}

function resolveAvdHome() {
  if (process.env.ANDROID_AVD_HOME && process.env.ANDROID_AVD_HOME.trim()) {
    return process.env.ANDROID_AVD_HOME.trim();
  }
  if (process.env.ANDROID_USER_HOME && process.env.ANDROID_USER_HOME.trim()) {
    return path.join(process.env.ANDROID_USER_HOME.trim(), "avd");
  }
  return path.join(os.homedir(), ".android", "avd");
}

function parseIni(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

function resolveAvdDir(avdName) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(avdName) || avdName.includes("..")) return null;
  const avdHome = resolveAvdHome();
  const iniPath = path.join(avdHome, avdName + ".ini");
  if (existsFile(iniPath)) {
    const ini = parseIni(fs.readFileSync(iniPath, "utf8"));
    if (ini.path && existsDir(ini.path)) return ini.path;
  }
  const fallback = path.join(avdHome, avdName + ".avd");
  return existsDir(fallback) ? fallback : null;
}

function scanSystemImages(sdkRoot) {
  if (!sdkRoot) return [];
  const root = path.join(sdkRoot, "system-images");
  if (!existsDir(root)) return [];
  const hostAbi = process.arch === "arm64" ? "arm64-v8a" : "x86_64";
  const images = [];
  for (const api of fs.readdirSync(root)) {
    const apiDir = path.join(root, api);
    if (!existsDir(apiDir)) continue;
    for (const tag of fs.readdirSync(apiDir)) {
      const tagDir = path.join(apiDir, tag);
      if (!existsDir(tagDir)) continue;
      for (const abi of fs.readdirSync(tagDir)) {
        const abiDir = path.join(tagDir, abi);
        if (!existsDir(abiDir)) continue;
        if (!existsFile(path.join(abiDir, "system.img")) && !existsFile(path.join(abiDir, "source.properties"))) {
          continue;
        }
        const pkg = "system-images;" + api + ";" + tag + ";" + abi;
        const apiLabel = api.replace(/^android-/i, "Android ");
        const tagLabel =
          tag === "google_apis_playstore"
            ? "Google Play"
            : tag === "google_apis"
              ? "Google APIs"
              : tag === "default"
                ? "AOSP"
                : tag.replaceAll("_", " ");
        const apiNum = Number(/^android-(\d+)/i.exec(api)?.[1] ?? 0);
        const mobilePriority =
          tag === "google_apis_playstore"
            ? 3
            : tag === "google_apis"
              ? 2
              : tag === "default"
                ? 1
                : 0;
        images.push({
          value: pkg,
          apiNum,
          abiMatch: abi === hostAbi ? 1 : 0,
          mobilePriority,
          tag,
          abi,
          label: [apiLabel, tagLabel, abi].filter(Boolean).join(" · "),
        });
      }
    }
  }
  return images.sort(
    (a, b) =>
      b.abiMatch - a.abiMatch ||
      b.mobilePriority - a.mobilePriority ||
      b.apiNum - a.apiNum ||
      b.label.localeCompare(a.label, undefined, { numeric: true }),
  );
}

const SAFE_PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;

function listAndroidDeviceProfiles(avdmanager) {
  const res = runAvdmanager(avdmanager, ["list", "device"]);
  if (res.status !== 0 || !res.stdout) return [];
  const header = "Available devices definitions:";
  const start = res.stdout.indexOf(header);
  const body = start === -1 ? res.stdout : res.stdout.slice(start + header.length);
  const profiles = [];
  for (const block of body.split(/^\s*-{3,}\s*$/m)) {
    let id = null;
    const fields = {};
    for (const raw of block.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = /^id:\s*(\d+)\s*or\s*"(.*)"\s*$/.exec(line);
      if (m) { id = m[2] || null; continue; }
      const sep = line.indexOf(":");
      if (sep > 0) fields[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
    }
    if (!id || !SAFE_PROFILE_ID.test(id) || id.includes("..")) continue;
    const label = fields.Name || id;
    const tag = fields.Tag || null;
    const norm = (id + " " + label).toLowerCase().replaceAll("_", " ").replaceAll("-", " ");
    const supported = tag === null && /pixel/.test(norm) && !/(?:fold|tablet|watch|buds|pixel c)/.test(norm);
    profiles.push({ value: id, label, supported, tag });
  }
  const pixelGen = (label) => Number(/\bpixel\s+(\d+)/i.exec(label)?.[1] ?? 0);
  return profiles.sort(
    (a, b) =>
      Number(b.supported) - Number(a.supported) ||
      (a.supported ? pixelGen(b.label) - pixelGen(a.label) : 0) ||
      a.label.localeCompare(b.label, undefined, { numeric: true }),
  );
}
`;

/**
 * Scans `$ANDROID_HOME/system-images` directly so options work on both legacy `sdkmanager`
 * and Android Command-Line Tools 24+ (where `sdkmanager --list_installed` dropped semicolons/pipes).
 */
const ANDROID_LIST_OPTIONS_SCRIPT =
  ANDROID_COMMON_HELPERS +
  String.raw`
const sdkRoot = resolveSdkRoot();
const images = scanSystemImages(sdkRoot);
const avdmanager = resolveAvdmanager(sdkRoot);
const profiles = listAndroidDeviceProfiles(avdmanager);
const fallbackModels =
  profiles.length > 0
    ? profiles.slice(0, 8).map(({ value, label, supported }) => ({ value, label, supported }))
    : [{ value: "pixel_9", label: "Pixel 9", supported: true }];
const mobileTags = ["default", "google_apis", "google_atd", "aosp_atd"];
const compatible = (profile, image) => {
  if (!profile.tag) {
    return !image.tag || mobileTags.some((prefix) => image.tag.startsWith(prefix));
  }
  if (!image.tag) return false;
  return profile.tag.startsWith(image.tag) || image.tag.startsWith(profile.tag);
};
const runtimes = images.map((image) => {
  const models = profiles
    .filter((p) => compatible(p, image))
    .map(({ value, label, supported }) => ({ value, label, supported }));
  return {
    value: image.value,
    label: image.label,
    models: models.length > 0 ? models : fallbackModels,
  };
});
console.log(JSON.stringify({ runtimes }));
`;

const ANDROID_CREATE_AVD_SCRIPT =
  ANDROID_COMMON_HELPERS +
  String.raw`
const payload = JSON.parse(fs.readFileSync(0, "utf8"));
const sdkRoot = resolveSdkRoot();
const avdmanager = resolveAvdmanager(sdkRoot);
const SAFE_HARDWARE_KEYS = [
  "hw.gpu.enabled",
  "hw.gpu.mode",
  "hw.keyboard",
  "hw.ramSize",
  "hw.cpu.ncore",
  "disk.dataPartition.size",
  "vm.heapSize",
  "hw.camera.back",
  "hw.camera.front",
  "hw.lcd.density",
  "hw.lcd.height",
  "hw.lcd.width",
  "fastboot.forceFastBoot",
];

let sourceConfig = {};
if (payload.sourceAvdName) {
  const sourceDir = resolveAvdDir(payload.sourceAvdName);
  if (sourceDir && existsFile(path.join(sourceDir, "config.ini"))) {
    sourceConfig = parseIni(fs.readFileSync(path.join(sourceDir, "config.ini"), "utf8"));
  }
}

const installedImages = scanSystemImages(sdkRoot);
let runtime = payload.runtime || "";
if (runtime) {
  if (installedImages.length > 0 && !installedImages.some((image) => image.value === runtime)) {
    console.log(JSON.stringify({ ok: false, errorCode: "runtime_not_found", error: "Requested Android system image is not installed: " + runtime }));
    process.exit(0);
  }
} else {
  if (sourceConfig["image.sysdir.1"]) {
    const fromSource = sourceConfig["image.sysdir.1"]
      .replace(/[\\/]+/g, ";")
      .replace(/^;+|;+$/g, "");
    if (installedImages.length === 0 || installedImages.some((image) => image.value === fromSource)) {
      runtime = fromSource;
    }
  }
  if (!runtime) {
    runtime = installedImages[0]?.value || "";
  }
}
if (!runtime) {
  console.log(JSON.stringify({ ok: false, errorCode: "runtime_missing", error: "No Android system image is installed in the SDK." }));
  process.exit(0);
}

const profiles = listAndroidDeviceProfiles(avdmanager);
const findProfile = (candidate) =>
  profiles.find((profile) => profile.value.toLowerCase() === candidate.toLowerCase());

let deviceType = payload.deviceType || "";
if (deviceType) {
  if (profiles.length > 0) {
    const matched = findProfile(deviceType);
    if (!matched) {
      console.log(JSON.stringify({ ok: false, errorCode: "device_type_not_found", error: "Unknown Android device profile: " + deviceType }));
      process.exit(0);
    }
    deviceType = matched.value;
  }
} else {
  const sourceDeviceName =
    sourceConfig["hw.device.name"] && sourceConfig["hw.device.name"] !== "<build>"
      ? sourceConfig["hw.device.name"]
      : "";
  // Android Studio-only profiles (e.g. medium_phone) may be absent from avdmanager; fall back cleanly.
  const matchedSource = sourceDeviceName ? findProfile(sourceDeviceName) : undefined;
  if (matchedSource) {
    deviceType = matchedSource.value;
  } else {
    const preferred =
      profiles.find((p) => p.value === "pixel_9") ||
      profiles.find((p) => p.supported) ||
      profiles[0];
    deviceType = preferred?.value || "";
  }
}

const args = ["create", "avd", "--name", payload.name, "--package", runtime];
if (deviceType) args.push("--device", deviceType);
const created = runAvdmanager(avdmanager, args, "no\n");
if (created.status !== 0) {
  const detail = [created.stderr, created.stdout, created.error?.message].filter(Boolean).join("\n").trim();
  const missingTool =
    created.error?.code === "ENOENT" ||
    created.status === 127 ||
    /not recognized as an internal or external command|command not found/i.test(detail);
  console.log(
    JSON.stringify({
      ok: false,
      errorCode: missingTool ? "emulator_tooling_missing" : "command_failed",
      error: detail || "avdmanager create avd failed.",
    }),
  );
  process.exit(0);
}

const avdDir = resolveAvdDir(payload.name);
if (avdDir && existsFile(path.join(avdDir, "config.ini"))) {
  const configPath = path.join(avdDir, "config.ini");
  const lines = fs.readFileSync(configPath, "utf8").split(/\r?\n/);
  const updates = new Map();
  const copySourceHardware =
    !payload.deviceType ||
    (sourceConfig["hw.device.name"] &&
      sourceConfig["hw.device.name"].toLowerCase() === payload.deviceType.toLowerCase());
  if (copySourceHardware) {
    for (const key of SAFE_HARDWARE_KEYS) {
      if (sourceConfig[key] !== undefined && sourceConfig[key] !== "") {
        updates.set(key, sourceConfig[key]);
      }
    }
  }
  updates.set("hw.gpu.enabled", "yes");
  updates.set("hw.gpu.mode", updates.get("hw.gpu.mode") || "auto");
  updates.set("hw.keyboard", "yes");
  updates.set("PlayStore.enabled", runtime.includes("google_apis_playstore") ? "yes" : "no");
  updates.set("avd.id", payload.name);
  updates.set("avd.name", payload.name);
  updates.set("avd.ini.displayname", payload.name);

  const seen = new Set();
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) return line;
    const idx = line.indexOf("=");
    if (idx <= 0) return line;
    const key = line.slice(0, idx).trim();
    if (!updates.has(key)) return line;
    seen.add(key);
    return key + "=" + updates.get(key);
  });
  for (const [key, value] of updates) {
    if (!seen.has(key)) nextLines.push(key + "=" + value);
  }
  const tmp = configPath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, nextLines.filter((line, i, arr) => i < arr.length - 1 || line !== "").join("\n") + "\n", "utf8");
  fs.renameSync(tmp, configPath);
}

const apiMatch = /;android-(\d+)/i.exec(runtime);
const version = apiMatch ? "Android API " + apiMatch[1] : "Android";
console.log(JSON.stringify({ ok: true, name: payload.name, version }));
`;

const ANDROID_DELETE_AVD_SCRIPT =
  ANDROID_COMMON_HELPERS +
  String.raw`
const name = process.argv[1];
const sdkRoot = resolveSdkRoot();
const avdmanager = resolveAvdmanager(sdkRoot);
const res = runAvdmanager(avdmanager, ["delete", "avd", "--name", name]);
if (res.status !== 0) {
  const detail = [res.stderr, res.stdout, res.error?.message].filter(Boolean).join("\n").trim();
  if (/there is no android virtual device/i.test(detail)) {
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }
  console.log(JSON.stringify({ ok: false, error: detail || "avdmanager delete avd failed." }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`;

export const listAndroidCreateOptions = Effect.fn("DeviceProvisioning.listAndroidCreateOptions")(
  function* (run: DeviceHostReady["run"], nodePath: string) {
    const res = yield* run(nodePath, ["-e", ANDROID_LIST_OPTIONS_SCRIPT], {
      timeoutMs: OPTIONS_TIMEOUT_MS,
    });
    if (res.code !== 0) {
      return yield* new DeviceOperationError({
        operation: "list device options",
        reason: "command_failed",
        exitCode: res.code,
        cause: res.stderr.trim() || res.stdout.trim(),
      });
    }
    const decoded = yield* decodeAndroidOptions(res.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new DeviceOperationError({
            operation: "list device options",
            reason: "invalid_payload",
            cause,
          }),
      ),
    );
    return decoded.runtimes satisfies ReadonlyArray<DeviceCreateOptionRuntime>;
  },
);

export const listIosCreateOptions = Effect.fn("DeviceProvisioning.listIosCreateOptions")(function* (
  run: DeviceHostReady["run"],
) {
  const res = yield* run("xcrun", ["simctl", "list", "runtimes", "--json"], {
    timeoutMs: OPTIONS_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    return yield* new DeviceOperationError({
      operation: "list device options",
      reason: "command_failed",
      exitCode: res.code,
      cause: res.stderr.trim() || res.stdout.trim(),
    });
  }
  const decoded = yield* decodeSimctlRuntimes(res.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({
          operation: "list device options",
          reason: "invalid_payload",
          cause,
        }),
    ),
  );
  return decoded.runtimes
    .filter(
      (runtime) =>
        runtime.isAvailable !== false &&
        (runtime.platform === "iOS" ||
          (runtime.platform === undefined && runtime.identifier.includes(".iOS-"))),
    )
    .map((runtime) => ({
      value: runtime.identifier,
      label: runtime.name || (runtime.version ? `iOS ${runtime.version}` : runtime.identifier),
      models: (runtime.supportedDeviceTypes ?? [])
        .map((deviceType) => ({
          value: deviceType.identifier,
          label: deviceType.name,
          supported: deviceType.identifier.includes("iPhone"),
        }))
        .toSorted(
          (a, b) =>
            Number(b.supported) - Number(a.supported) ||
            a.label.localeCompare(b.label, undefined, { numeric: true }),
        ),
    }))
    .filter((runtime) => runtime.models.length > 0)
    .toSorted((a, b) => b.label.localeCompare(a.label, undefined, { numeric: true }));
});

export const createAndroidVirtualDevice = Effect.fn(
  "DeviceProvisioning.createAndroidVirtualDevice",
)(function* (
  run: DeviceHostReady["run"],
  nodePath: string,
  input: {
    readonly name: string;
    readonly runtime?: string | undefined;
    readonly deviceType?: string | undefined;
    readonly sourceAvdName?: string | undefined;
  },
): Effect.fn.Return<HostDevice, DeviceOperationError> {
  if (!isSafeAvdName(input.name)) {
    return yield* new DeviceOperationError({
      operation: "create",
      reason: "invalid_name",
      cause: input.name,
    });
  }
  if (input.runtime !== undefined && !isSafeAndroidRuntime(input.runtime)) {
    return yield* new DeviceOperationError({
      operation: "create",
      reason: "runtime_not_found",
      cause: input.runtime,
    });
  }
  if (input.deviceType !== undefined && !isSafeAndroidDeviceType(input.deviceType)) {
    return yield* new DeviceOperationError({
      operation: "create",
      reason: "device_type_not_found",
      cause: input.deviceType,
    });
  }
  const stdin = yield* encodeAndroidCreatePayload({
    name: input.name,
    ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
    ...(input.deviceType === undefined ? {} : { deviceType: input.deviceType }),
    ...(input.sourceAvdName === undefined ? {} : { sourceAvdName: input.sourceAvdName }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "create", reason: "invalid_payload", cause }),
    ),
  );
  const res = yield* run(nodePath, ["-e", ANDROID_CREATE_AVD_SCRIPT], {
    timeoutMs: PROVISION_TIMEOUT_MS,
    stdin,
  });
  if (res.code !== 0) {
    return yield* new DeviceOperationError({
      operation: "create",
      reason: "command_failed",
      exitCode: res.code,
      cause: res.stderr.trim() || res.stdout.trim(),
    });
  }
  const parsed = yield* decodeAndroidCreateResult(res.stdout.trim()).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "create", reason: "invalid_payload", cause }),
    ),
  );
  if (!parsed.ok) {
    return yield* new DeviceOperationError({
      operation: "create",
      reason: parsed.errorCode ?? "command_failed",
      cause: parsed.error ?? "Failed to create Android virtual device.",
    });
  }
  const createdName = parsed.name ?? input.name;
  return {
    id: createdName,
    name: createdName,
    platform: "android",
    version: parsed.version ?? "Android",
    booted: false,
    physical: false,
  };
});

export const removeAndroidVirtualDevice = Effect.fn(
  "DeviceProvisioning.removeAndroidVirtualDevice",
)(function* (run: DeviceHostReady["run"], nodePath: string, avdName: string) {
  if (!isSafeAvdName(avdName)) {
    return yield* new DeviceOperationError({
      operation: "remove",
      reason: "invalid_name",
      cause: avdName,
    });
  }
  const res = yield* run(nodePath, ["-e", ANDROID_DELETE_AVD_SCRIPT, avdName], {
    timeoutMs: PROVISION_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    return yield* new DeviceOperationError({
      operation: "remove",
      reason: "command_failed",
      exitCode: res.code,
      cause: res.stderr.trim() || res.stdout.trim(),
    });
  }
  const parsed = yield* decodeAndroidDeleteResult(res.stdout.trim()).pipe(
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "remove", reason: "invalid_payload", cause }),
    ),
  );
  if (!parsed.ok) {
    return yield* new DeviceOperationError({
      operation: "remove",
      reason: "command_failed",
      cause: parsed.error ?? "Failed to delete Android virtual device.",
    });
  }
});

const inspectIosSimulatorSpec = Effect.fn("DeviceProvisioning.inspectIosSimulatorSpec")(function* (
  run: DeviceHostReady["run"],
  udid: string,
) {
  const listed = yield* run("xcrun", ["simctl", "list", "devices", "--json"], {
    timeoutMs: OPTIONS_TIMEOUT_MS,
  });
  if (listed.code !== 0) return null;
  const decoded = yield* decodeSimctlDevices(listed.stdout).pipe(Effect.option);
  if (decoded._tag === "None") return null;
  for (const [runtime, devices] of Object.entries(decoded.value.devices)) {
    const match = devices.find((candidate) => candidate.udid === udid);
    if (match?.deviceTypeIdentifier) {
      return { runtime, deviceType: match.deviceTypeIdentifier };
    }
  }
  return null;
});

export const createIosVirtualDevice = Effect.fn("DeviceProvisioning.createIosVirtualDevice")(
  function* (
    run: DeviceHostReady["run"],
    input: {
      readonly name: string;
      readonly runtime?: string | undefined;
      readonly deviceType?: string | undefined;
      readonly sourceUdid?: string | undefined;
    },
  ): Effect.fn.Return<HostDevice, DeviceOperationError> {
    if (input.name.startsWith("-")) {
      return yield* new DeviceOperationError({
        operation: "create",
        reason: "invalid_name",
        cause: input.name,
      });
    }
    if (input.runtime?.startsWith("-")) {
      return yield* new DeviceOperationError({
        operation: "create",
        reason: "runtime_not_found",
        cause: input.runtime,
      });
    }
    if (input.deviceType?.startsWith("-")) {
      return yield* new DeviceOperationError({
        operation: "create",
        reason: "device_type_not_found",
        cause: input.deviceType,
      });
    }
    let runtime = input.runtime;
    let deviceType = input.deviceType;
    if ((!runtime || !deviceType) && input.sourceUdid) {
      const spec = yield* inspectIosSimulatorSpec(run, input.sourceUdid);
      if (spec) {
        runtime ??= spec.runtime;
        deviceType ??= spec.deviceType;
      }
    }
    const runtimes = yield* listIosCreateOptions(run);
    const selectedRuntime = runtime
      ? runtimes.find((entry) => entry.value === runtime)
      : runtimes[0];
    if (!selectedRuntime) {
      return yield* new DeviceOperationError({
        operation: "create",
        reason: runtime ? "runtime_not_found" : "runtime_missing",
        cause: runtime ?? "No available iOS simulator runtime was found on this host.",
      });
    }
    runtime = selectedRuntime.value;
    const runtimeLabel = selectedRuntime.label;
    if (deviceType) {
      if (!selectedRuntime.models.some((model) => model.value === deviceType)) {
        return yield* new DeviceOperationError({
          operation: "create",
          reason: "device_type_not_found",
          cause: deviceType,
        });
      }
    } else {
      const selectedModel =
        selectedRuntime.models.find((model) => model.supported) ?? selectedRuntime.models[0];
      if (!selectedModel) {
        return yield* new DeviceOperationError({
          operation: "create",
          reason: "device_type_not_found",
          cause: selectedRuntime.label,
        });
      }
      deviceType = selectedModel.value;
    }
    const created = yield* run("xcrun", ["simctl", "create", input.name, deviceType, runtime], {
      timeoutMs: PROVISION_TIMEOUT_MS,
    });
    const udid = created.stdout.trim();
    if (created.code !== 0 || !udid) {
      return yield* new DeviceOperationError({
        operation: "create",
        reason: "command_failed",
        exitCode: created.code,
        cause: created.stderr.trim() || created.stdout.trim() || "xcrun simctl create failed.",
      });
    }
    return {
      id: udid,
      name: input.name,
      platform: "ios",
      version: runtimeLabel,
      booted: false,
      physical: false,
    };
  },
);

export const removeIosVirtualDevice = Effect.fn("DeviceProvisioning.removeIosVirtualDevice")(
  function* (run: DeviceHostReady["run"], udid: string) {
    const res = yield* run("xcrun", ["simctl", "delete", udid], {
      timeoutMs: PROVISION_TIMEOUT_MS,
    });
    if (res.code !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim();
      if (/invalid device/i.test(detail)) {
        return;
      }
      return yield* new DeviceOperationError({
        operation: "remove",
        reason: "command_failed",
        exitCode: res.code,
        cause: detail,
      });
    }
  },
);

export const unsupportedProvisioning = (operation: "create" | "remove", platform: DevicePlatform) =>
  new DeviceActionUnavailableError({ operation, platform, reason: "unsupported" });
