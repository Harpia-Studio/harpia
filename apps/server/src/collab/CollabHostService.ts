/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-date -- Manages embedded Collab server, Tailscale CLI detection, and local ngrok child process. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { startCollabServer, type RunningCollabServer } from "@harpia/collab-server";
import type { CollabHostExposure, CollabHostStartInput, CollabHostStatus } from "@harpia/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { CollabClientError } from "./CollabClientService.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

interface PersistedCollabHostConfig {
  readonly enabled: boolean;
  readonly autoStart: boolean;
  readonly host: string;
  readonly port: number;
  readonly exposure: CollabHostExposure;
  readonly ngrokDomain?: string | undefined;
}

const DEFAULT_HOST_CONFIG: PersistedCollabHostConfig = {
  enabled: false,
  autoStart: true,
  host: "0.0.0.0",
  port: 4773,
  exposure: "local",
};

function readPersistedConfig(configPath: string): PersistedCollabHostConfig {
  try {
    const raw = NodeFS.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedCollabHostConfig>;
    const exposure: CollabHostExposure =
      parsed.exposure === "tailscale" || parsed.exposure === "ngrok" ? parsed.exposure : "local";
    return {
      enabled: Boolean(parsed.enabled),
      autoStart: parsed.autoStart !== false,
      host: typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim() : "0.0.0.0",
      port:
        typeof parsed.port === "number" &&
        Number.isInteger(parsed.port) &&
        parsed.port >= 1024 &&
        parsed.port <= 65535
          ? parsed.port
          : 4773,
      exposure,
      ...(typeof parsed.ngrokDomain === "string" && parsed.ngrokDomain.trim()
        ? { ngrokDomain: parsed.ngrokDomain.trim() }
        : {}),
    };
  } catch {
    return DEFAULT_HOST_CONFIG;
  }
}

function writePersistedConfig(configPath: string, config: PersistedCollabHostConfig): void {
  NodeFS.mkdirSync(NodePath.dirname(configPath), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(configPath, JSON.stringify(config, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}

function detectLanIp(): string | null {
  const interfaces = NodeOS.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("100.")) {
        return entry.address;
      }
    }
  }
  return null;
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function localConnectHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "::") return "127.0.0.1";
  return trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
}

async function detectTailscale(): Promise<{
  readonly available: boolean;
  readonly ip: string | null;
  readonly dnsName: string | null;
}> {
  try {
    const { stdout } = await execFileAsync("tailscale", ["status", "--json"], {
      timeout: 2500,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as {
      readonly BackendState?: string;
      readonly Self?: {
        readonly TailscaleIPs?: ReadonlyArray<string>;
        readonly DNSName?: string;
      };
    };
    const ips = parsed.Self?.TailscaleIPs ?? [];
    const ipv4 = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) ?? null;
    const rawDns = parsed.Self?.DNSName?.trim() ?? "";
    const dnsName = rawDns ? rawDns.replace(/\.$/, "") : null;
    const online = parsed.BackendState === "Running" && (ipv4 !== null || dnsName !== null);
    return { available: online, ip: ipv4, dnsName };
  } catch {
    return { available: false, ip: null, dnsName: null };
  }
}

async function detectNgrokBinary(): Promise<boolean> {
  try {
    await execFileAsync("ngrok", ["version"], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

async function pollNgrokPublicUrl(port: number, maxAttempts = 20): Promise<string | null> {
  const portPattern = new RegExp(`(?:^|:)${port}$`);
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      const res = await fetch("http://127.0.0.1:4040/api/tunnels");
      if (res.ok) {
        const data = (await res.json()) as {
          readonly tunnels?: ReadonlyArray<{
            readonly public_url?: string;
            readonly config?: { readonly addr?: string };
          }>;
        };
        const match = data.tunnels?.find(
          (t) =>
            t.public_url?.startsWith("https://") &&
            typeof t.config?.addr === "string" &&
            portPattern.test(t.config.addr.trim()),
        );
        if (match?.public_url) {
          return match.public_url.replace(/\/+$/, "");
        }
      }
    } catch {
      // ngrok local API not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return null;
}

export interface CollabHostServiceShape {
  readonly getStatus: () => Effect.Effect<CollabHostStatus, CollabClientError>;
  readonly start: (
    input: CollabHostStartInput,
  ) => Effect.Effect<CollabHostStatus, CollabClientError>;
  readonly stop: () => Effect.Effect<CollabHostStatus, CollabClientError>;
  readonly clearBootstrapToken: () => Effect.Effect<void>;
}

export class CollabHostService extends Context.Service<CollabHostService, CollabHostServiceShape>()(
  "harpia/collab/CollabHostService",
) {
  static readonly layer = Layer.effect(
    CollabHostService,
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const configPath = NodePath.join(serverConfig.baseDir, "collab-host.json");
      const dbPath = NodePath.join(serverConfig.baseDir, "collab-server.sqlite");
      const lifecycleLock = Semaphore.makeUnsafe(1);

      let config: PersistedCollabHostConfig = readPersistedConfig(configPath);
      let runningServer: RunningCollabServer | null = null;
      let ngrokChild: NodeChildProcess.ChildProcess | null = null;
      let ngrokUrl: string | null = null;
      let lastBootstrapToken: string | null = null;
      let startedAt: string | null = null;
      let lastError: string | null = null;
      const logBuffer: string[] = [];

      const pushLog = (message: string) => {
        const stamp = DateTime.formatIso(DateTime.makeUnsafe(Date.now())).slice(11, 19);
        logBuffer.push(`[${stamp}] ${message}`);
        if (logBuffer.length > 100) {
          logBuffer.splice(0, logBuffer.length - 100);
        }
      };

      const killNgrok = () => {
        if (ngrokChild && !ngrokChild.killed) {
          try {
            ngrokChild.kill("SIGTERM");
          } catch {
            // ignore already-exited child
          }
        }
        ngrokChild = null;
        ngrokUrl = null;
      };

      const stopInternal = async () => {
        killNgrok();
        if (runningServer) {
          const prev = runningServer;
          runningServer = null;
          startedAt = null;
          lastBootstrapToken = null;
          await prev.close().catch(() => undefined);
          pushLog("Local Collab Server stopped.");
        }
      };

      const buildStatus = async (): Promise<CollabHostStatus> => {
        const lanIp = detectLanIp();
        const [ts, ngrokAvailable] = await Promise.all([detectTailscale(), detectNgrokBinary()]);
        const port = config.port;
        const loopbackOnly = isLoopbackBindHost(config.host);
        const localUrl = `http://${localConnectHost(config.host)}:${port}`;
        const lanUrl = !loopbackOnly && lanIp ? `http://${lanIp}:${port}` : null;
        const tailscaleHost = ts.ip ?? ts.dnsName;
        const tailscaleUrl =
          !loopbackOnly && ts.available && tailscaleHost ? `http://${tailscaleHost}:${port}` : null;

        let publicUrl = localUrl;
        if (config.exposure === "ngrok" && ngrokUrl) {
          publicUrl = ngrokUrl;
        } else if (config.exposure === "tailscale" && tailscaleUrl) {
          publicUrl = tailscaleUrl;
        } else if (lanUrl) {
          publicUrl = lanUrl;
        }

        return {
          running: runningServer !== null,
          host: config.host,
          port,
          localUrl,
          lanUrl,
          tailscaleAvailable: ts.available,
          tailscaleIp: ts.ip,
          tailscaleDnsName: ts.dnsName,
          tailscaleUrl,
          ngrokAvailable,
          ngrokUrl,
          publicUrl,
          exposure: config.exposure,
          autoStart: config.autoStart,
          dbPath,
          bootstrapToken: lastBootstrapToken,
          startedAt,
          error: lastError,
          logs: [...logBuffer],
        };
      };

      const startInternal = async (
        input: CollabHostStartInput,
        nowIso: string,
      ): Promise<CollabHostStatus> => {
        await stopInternal();
        lastError = null;

        const nextHost =
          typeof input.host === "string" && input.host.trim() ? input.host.trim() : config.host;
        const nextPort =
          typeof input.port === "number" &&
          Number.isInteger(input.port) &&
          input.port >= 1024 &&
          input.port <= 65535
            ? input.port
            : config.port;
        const nextExposure = input.exposure ?? config.exposure;
        const nextAutoStart = input.autoStart ?? config.autoStart;
        const nextNgrokDomain =
          input.ngrokDomain !== undefined
            ? input.ngrokDomain.trim() || undefined
            : config.ngrokDomain;

        const candidateConfig: PersistedCollabHostConfig = {
          enabled: true,
          autoStart: nextAutoStart,
          host: nextHost,
          port: nextPort,
          exposure: nextExposure,
          ...(nextNgrokDomain ? { ngrokDomain: nextNgrokDomain } : {}),
        };

        const started = await startCollabServer({
          host: candidateConfig.host,
          port: candidateConfig.port,
          dbPath,
          forceRotateBootstrapIfNoUsers: true,
          onLog: pushLog,
        });
        try {
          writePersistedConfig(configPath, candidateConfig);
        } catch (persistErr) {
          await started.close().catch(() => undefined);
          throw persistErr;
        }
        config = candidateConfig;

        runningServer = started;
        startedAt = nowIso;
        lastBootstrapToken = started.bootstrapToken;
        pushLog(`Listening on ${started.url} (exposure=${config.exposure})`);
        if (started.bootstrapToken) {
          pushLog("Generated first-boot Admin bootstrap token.");
        }

        if (config.exposure === "tailscale") {
          const ts = await detectTailscale();
          if (!ts.available) {
            lastError =
              "Tailscale is not running on this machine. Using local address until online.";
            pushLog(lastError);
          } else if (isLoopbackBindHost(config.host)) {
            lastError =
              "Bind IP is loopback-only (127.0.0.1). Set Bind IP to 0.0.0.0 for Tailscale.";
            pushLog(lastError);
          }
        } else if (config.exposure === "ngrok") {
          const hasNgrok = await detectNgrokBinary();
          if (!hasNgrok) {
            lastError =
              "ngrok CLI not found in PATH. Install ngrok and run `ngrok config add-authtoken <token>` first.";
            pushLog(lastError);
          } else {
            const args = ["http", String(config.port), "--log=stdout"];
            if (config.ngrokDomain) {
              args.push(`--domain=${config.ngrokDomain}`);
            }
            const child = NodeChildProcess.spawn("ngrok", args, {
              stdio: "ignore",
            });
            ngrokChild = child;
            child.once("error", (spawnErr) => {
              lastError = `ngrok failed to launch: ${spawnErr.message}`;
              pushLog(lastError);
              if (ngrokChild === child) {
                ngrokChild = null;
                ngrokUrl = null;
              }
            });
            child.once("exit", () => {
              if (ngrokChild === child) {
                ngrokChild = null;
                ngrokUrl = null;
              }
            });
            const discovered = await pollNgrokPublicUrl(config.port);
            if (discovered) {
              ngrokUrl = discovered;
              pushLog(`ngrok tunnel online: ${discovered}`);
            } else {
              killNgrok();
              lastError =
                "ngrok started but no public HTTPS tunnel appeared for this port on http://127.0.0.1:4040. Check your ngrok authtoken.";
              pushLog(lastError);
            }
          }
        }

        return buildStatus();
      };

      yield* Effect.addFinalizer(() => Effect.promise(() => stopInternal()));

      if (config.enabled && config.autoStart) {
        yield* Effect.forkScoped(
          lifecycleLock.withPermits(1)(
            Effect.gen(function* () {
              const nowMillis = yield* Clock.currentTimeMillis;
              const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMillis));
              yield* Effect.promise(() =>
                startInternal({}, nowIso).catch((cause) => {
                  lastError = cause instanceof Error ? cause.message : String(cause);
                  pushLog(`Auto-start failed: ${lastError}`);
                  return undefined;
                }),
              );
            }),
          ),
        );
      }

      const getStatus = Effect.fn("CollabHostService.getStatus")(function* () {
        return yield* Effect.tryPromise({
          try: () => buildStatus(),
          catch: (cause) =>
            new CollabClientError({
              code: "network_error",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        });
      });

      const start = Effect.fn("CollabHostService.start")(function* (input: CollabHostStartInput) {
        return yield* lifecycleLock.withPermits(1)(
          Effect.gen(function* () {
            const nowMillis = yield* Clock.currentTimeMillis;
            const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMillis));
            return yield* Effect.tryPromise({
              try: () => startInternal(input, nowIso),
              catch: (cause) => {
                lastError = cause instanceof Error ? cause.message : String(cause);
                return new CollabClientError({
                  code: "network_error",
                  detail: lastError,
                });
              },
            });
          }),
        );
      });

      const stop = Effect.fn("CollabHostService.stop")(function* () {
        return yield* lifecycleLock.withPermits(1)(
          Effect.tryPromise({
            try: async () => {
              await stopInternal();
              const nextConfig = { ...config, enabled: false };
              writePersistedConfig(configPath, nextConfig);
              config = nextConfig;
              lastError = null;
              return buildStatus();
            },
            catch: (cause) =>
              new CollabClientError({
                code: "network_error",
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
          }),
        );
      });

      const clearBootstrapToken = () =>
        Effect.sync(() => {
          lastBootstrapToken = null;
        });

      return {
        getStatus,
        start,
        stop,
        clearBootstrapToken,
      } satisfies CollabHostServiceShape;
    }),
  );
}
