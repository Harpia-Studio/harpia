import {
  type DeviceActionInput,
  type DeviceCloseInput,
  type DeviceConfigureInput,
  type DeviceCreateInput,
  type DeviceCreateOptions,
  type DeviceCreateOptionsInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceError,
  DeviceHostId,
  DeviceId,
  DeviceHostUnavailableError,
  DeviceNotFoundError,
  DeviceOperationError,
  type DeviceOpenInput,
  DevicePlatform,
  DevicePlatformUnavailableError,
  type DeviceRemoveInput,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceShutdownInput,
  type DeviceSummary,
  type DeviceEasAccount,
  DeviceEasAccountError,
  type DeviceEasAccountInput,
  type DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  type DeviceSimlockIdentityInput,
  type DeviceHostConfig,
  type EasDeviceHostConfig,
  type SimlockDeviceHostConfig,
  type SshDeviceHostConfig,
  type DeviceHostSummary,
  isManagedParallelDevice,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
  nextParallelDeviceName,
  ThreadId,
} from "@harpia/contracts";
import { extractPng } from "@harpia/shared/png";
import { SshCommandError } from "@harpia/ssh/errors";
import * as FileSystem from "effect/FileSystem";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@harpia/shared/nodeRuntime";
import * as Path from "effect/Path";
import {
  DeviceToolchainInstallError,
  ensureAgentDevice,
  ensureDeviceHub,
} from "./DeviceToolchain.ts";
import {
  agentDeviceCloseOutcome,
  bindAgentDeviceLauncher,
  ensureAgentDeviceShim,
  pruneAgentDeviceLaunchers,
} from "./AgentDeviceShim.ts";
import * as ServerConfig from "../config.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSettings from "../serverSettings.ts";
import { isLocalSshDeviceHost, remoteSshDeviceHosts } from "./localSshDeviceHost.ts";

import { readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import { unsupportedProvisioning } from "./DeviceProvisioning.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SecretResolver from "@harpia/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";
import * as EasDeviceHost from "./EasDeviceHost.ts";
import * as SimlockDeviceHost from "./SimlockDeviceHost.ts";
import * as HostProcess from "@harpia/shared/HostProcess";
import { makeExpoApi } from "./ExpoApi.ts";
import * as Exit from "effect/Exit";
import * as LocalDeviceHost from "./LocalDeviceHost.ts";

export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

const isSshCommandError = Schema.is(SshCommandError);

// Only these lines, printed by the bootstrap script itself, are safe to expose from stderr.
const sshProbePrerequisites = new Map([
  [
    "Node is missing from the non-interactive SSH PATH",
    "Connected over SSH, but Node is not on this host's PATH for non-interactive SSH commands.",
  ],
  [
    "Node 22.12 or newer is required on the device host.",
    "Connected over SSH, but this host's Node is older than 22.12. Install Node 22.12 or newer.",
  ],
  [
    "npm is missing from the non-interactive SSH PATH.",
    "Connected over SSH, but npm is not on this host's PATH for non-interactive SSH commands.",
  ],
]);

const sshProbeFailureMessage = (error: DeviceHost.DeviceHostError): string => {
  if (SshDeviceHost.isSshConnectError(error.cause)) return error.cause.message;
  const windows = SshDeviceHost.isSshWindowsHostError(error.cause) ? error.cause : null;
  const cause = windows ? windows.cause : error.cause;
  if (
    !isSshCommandError(cause) ||
    cause.exitCode === null ||
    cause.exitCode < 1 ||
    (cause.exitCode > 254 && cause.exitCode !== 9009)
  )
    return "Could not connect to this host over SSH.";

  const prerequisite =
    cause.exitCode === 1
      ? cause.stderr
          .split(/\r?\n/u)
          .map((line) => sshProbePrerequisites.get(line.trim()))
          .find((message) => message !== undefined)
      : undefined;
  if (prerequisite) return prerequisite;
  if (windows) return windows.message;

  return `Connected over SSH, but the device host check failed (exit code ${cause.exitCode}).`;
};

const isToolchainInstallError = Schema.is(DeviceToolchainInstallError);

const actionableHostFailure = (error: DeviceHost.DeviceHostError): string | undefined => {
  if (error.step === "probe") return sshProbeFailureMessage(error);
  if (isToolchainInstallError(error.cause) && error.cause.reason === "npm_not_found")
    return error.cause.message;
  return undefined;
};

export interface DeviceScreenshot {
  readonly device: DeviceSummary;
  readonly png: Uint8Array;
}

export interface DeviceReadiness extends DeviceHost.DeviceHostReady {
  readonly hostId: DeviceHostId;
}

export interface DeviceAgentReadiness extends DeviceReadiness {
  /** Null when each device has its own daemon; see `DeviceOperations.agentEndpoint`. */
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
}

const DeviceHostName = Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) });
const hostName = (host: typeof DeviceHostName.Type) => host.label ?? `host ${host.id}`;

export class DeviceHostAmbiguousError extends Schema.TaggedError<DeviceHostAmbiguousError>()(
  "DeviceHostAmbiguousError",
  { deviceId: DeviceId, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is on more than one host: ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceOnOtherHostError extends Schema.TaggedError<DeviceOnOtherHostError>()(
  "DeviceOnOtherHostError",
  { deviceId: DeviceId, host: DeviceHostName, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not on ${hostName(this.host)}. It is on ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceListFailedError extends Schema.TaggedError<DeviceListFailedError>()(
  "DeviceListFailedError",
  {
    deviceId: DeviceId,
    hosts: Schema.Array(Schema.Struct({ ...DeviceHostName.fields, detail: Schema.String })),
  },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not in the last device list, and listing devices failed on ${this.hosts.map((host) => `${hostName(host)} (${host.detail})`).join(", ")}.`;
  }
}

export const isDeviceListFailedError = Schema.is(DeviceListFailedError);

export class DeviceParallelLimitError extends Schema.TaggedError<DeviceParallelLimitError>()(
  "DeviceParallelLimitError",
  {
    hostId: DeviceHostId,
    hostLabel: Schema.optional(Schema.String),
    platform: DevicePlatform,
    /** Null when the host does not support local/SSH parallel provisioning (e.g. cloud/pool hosts). */
    limit: Schema.NullOr(Schema.Int),
    holders: Schema.Array(ThreadId),
  },
) {
  override get message(): string {
    const where = hostName({ id: this.hostId, label: this.hostLabel });
    if (this.limit === null) {
      return `All ${this.platform} devices on ${where} are currently in use by other active threads, and this host does not support automatic parallel device provisioning. Wait for another thread to finish or choose another host.`;
    }
    if (this.limit === 0) {
      return `All ${this.platform} devices on ${where} are currently in use by other active threads, and automatic parallel device creation is disabled (maxParallelManagedDevices = 0). Raise the limit in Settings > Devices or create a device explicitly with device_create.`;
    }
    return `All ${this.platform} devices on ${where} are currently in use by other active threads, and the parallel managed device limit (${this.limit}) has been reached. Raise the limit in Settings > Devices, wait for another thread to finish, or remove an unused parallel device.`;
  }
}

export class DeviceInUseError extends Schema.TaggedError<DeviceInUseError>()("DeviceInUseError", {
  hostId: DeviceHostId,
  deviceId: DeviceId,
  deviceName: Schema.String,
  holders: Schema.Array(ThreadId),
}) {
  override get message(): string {
    return `Device ${this.deviceName} (${this.deviceId}) is actively in use by another thread.`;
  }
}

export interface DeviceAllocation {
  readonly device: DeviceSummary;
  readonly provisioned: boolean;
}

export interface DeviceActiveHolder {
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
  readonly threadId: ThreadId;
}

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly testHost: (
      config: SshDeviceHostConfig,
    ) => Effect.Effect<DeviceHostSummary, DeviceError>;
    /** Who an Expo credential signs in as and which Expo projects it can run sessions under. */
    readonly easAccount: (
      input: DeviceEasAccountInput,
    ) => Effect.Effect<DeviceEasAccount, DeviceEasAccountError>;
    /** Who a Simlock agent token is; without a gateway or token, this machine's agent-device's. */
    readonly simlockIdentity: (
      input: DeviceSimlockIdentityInput,
    ) => Effect.Effect<DeviceSimlockIdentity, DeviceSimlockIdentityError>;
    /**
     * The agent-device flags that reach the device: its config and session,
     * and the id agent-device selects it by, which can differ from its id here.
     */
    readonly agentTarget: (input: {
      threadId: ThreadId;
      hostId: DeviceHostId;
      deviceId: DeviceId;
    }) => Effect.Effect<
      {
        readonly agentDeviceId: string | null;
        readonly session: string;
        readonly args: ReadonlyArray<string>;
        readonly installDirectory?: string | undefined;
      },
      DeviceError
    >;
    /**
     * The command agents run for one agent-device session; it is removed when the session ends.
     * None when the session closed before it could be bound.
     */
    readonly agentLauncher: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
      readonly targetArgs: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<string>, DeviceError>;
    readonly state: Effect.Effect<DeviceServiceState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<DeviceServiceState>, never, Scope.Scope>;
    readonly configure: (
      input: DeviceConfigureInput,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly list: Effect.Effect<DeviceServiceState, DeviceError>;
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly inspect: Effect.Effect<DeviceServiceState>;
    readonly retryHost: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly open: (
      input: DeviceOpenInput,
      context?: DeviceHost.DeviceOpenContext,
    ) => Effect.Effect<DeviceSession, DeviceError>;
    readonly close: (input: DeviceCloseInput) => Effect.Effect<void, DeviceError>;
    readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
    readonly createOptions: (
      input: DeviceCreateOptionsInput,
    ) => Effect.Effect<DeviceCreateOptions, DeviceError>;
    readonly create: (input: DeviceCreateInput) => Effect.Effect<DeviceSummary, DeviceError>;
    readonly remove: (
      input: DeviceRemoveInput,
      guard?: {
        readonly threadId: ThreadId;
        readonly isThreadActive: (holderThreadId: ThreadId) => Effect.Effect<boolean>;
      },
    ) => Effect.Effect<void, DeviceError | DeviceInUseError>;
    readonly allocateForThread: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly platform: DevicePlatform;
      readonly preferredDeviceId?: DeviceId | undefined;
      readonly sourceDeviceId?: DeviceId | undefined;
      readonly allowProvision?: boolean | undefined;
      readonly isThreadActive: (holderThreadId: ThreadId) => Effect.Effect<boolean>;
    }) => Effect.Effect<DeviceAllocation, DeviceError | DeviceParallelLimitError, Scope.Scope>;
    readonly activeDeviceHolders: (input: {
      readonly threadId: ThreadId;
      readonly hostId?: DeviceHostId | undefined;
      readonly isThreadActive: (holderThreadId: ThreadId) => Effect.Effect<boolean>;
    }) => Effect.Effect<ReadonlyArray<DeviceActiveHolder>>;
    readonly detail: (input: DeviceDetailInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly screenshot: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<DeviceScreenshot, DeviceError>;
    /**
     * The device an id names in the last listing. Ids are unique per host, not across hosts (an
     * Android AVD name can exist on two), so a hostId decides, and without one it must be on a
     * single host. Missing ids fall back to a lone running AVD unless Android discovery failed.
     */
    readonly locateDevice: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSummary>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError | DeviceListFailedError
    >;
    /** As `locateDevice`, among the devices a thread has open. */
    readonly locateSession: (input: {
      readonly threadId: ThreadId;
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSession>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    readonly readiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness, DeviceError>;
    readonly readinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceReadiness | null, DeviceError>;
    readonly agentReadinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceAgentReadiness | null, DeviceError>;
    readonly currentReadiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness | null>;
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Other threads' sessions on a device that were handed their own agent-device session, so
     * they may hold the daemon's claim on it. A session the host leases to every thread never is.
     */
    readonly agentClaims: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Retires `claim` only if it is still live and `idle` holds when checked under the lifecycle
     * lock. Returns whether it did. Run starts do not take this lock.
     */
    readonly releaseIdleClaim: (
      claim: DeviceSession,
      idle: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean, DeviceError>;
  }
>()("harpia/device/DeviceService") {}

// Opening one pool model or AVD twice gives two devices; then the opened-as id names neither.
const sessionsOpenedBy = (sessions: ReadonlyArray<DeviceSession>, deviceId: DeviceId) => {
  const exact = sessions.filter((session) => session.deviceId === deviceId);
  if (exact.length > 0) return exact;
  const aliased = sessions.filter((session) => session.openedAs === deviceId);
  return aliased.filter((session) =>
    aliased.every(
      (other) => other.hostId !== session.hostId || other.deviceId === session.deviceId,
    ),
  );
};

interface ServiceState {
  readonly state: DeviceServiceState;
}

export interface AgentDeviceLaunchers {
  readonly bind: (input: {
    readonly session: string;
    readonly targetArgs: ReadonlyArray<string>;
  }) => Effect.Effect<string, DeviceError>;
  /** Removes every launcher whose session is not in `live`. */
  readonly prune: (live: ReadonlySet<string>) => Effect.Effect<void>;
  /** Ends the agent-device session behind a launcher, which releases its claim on the device. */
  readonly release?: (launcher: string) => Effect.Effect<void>;
}

export const makeWithHosts = Effect.fn("DeviceService.makeWithHosts")(function* (
  hosts: ReadonlyMap<DeviceHostId, DeviceHost.DeviceHost["Service"]>,
  testHost: DeviceService["Service"]["testHost"] = (host) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "SSH probing is unavailable in this device service.",
      }),
    ),
  configureAgent: (
    hostId: DeviceHostId,
    endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
    deviceId?: DeviceId,
  ) => Effect.Effect<string, DeviceError> = (hostId) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId,
        reason: "Agent configuration is unavailable in this device service.",
      }),
    ),
  installTool?: (tool: "hub" | "agent") => Effect.Effect<unknown, DeviceError>,
  launchers?: AgentDeviceLaunchers,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const lifecycleLock = yield* Semaphore.make(1);
  const allocationLock = yield* Semaphore.make(1);
  const createLock = yield* Semaphore.make(1);
  const readDeviceSettings = settings.getSettings.pipe(
    Effect.map((value) => ({
      enabled: value.enableDeviceSupport,
      agentAccessEnabled: value.enableAgentDeviceAccess,
      onboardingCompleted: value.deviceOnboardingCompleted,
      maxParallelManagedDevices: value.maxParallelManagedDevices,
    })),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "settings", reason: "settings_failed", cause }),
    ),
  );
  const initialSettings = yield* readDeviceSettings;

  interface DeviceReservation {
    readonly token: symbol;
    readonly kind: "allocate" | "create" | "remove";
    readonly threadId?: ThreadId | undefined;
    readonly hostId: DeviceHostId;
    readonly deviceId: DeviceId;
    readonly deviceName: string;
    readonly platform: DevicePlatform;
  }
  const reservations = new Set<DeviceReservation>();
  const reservationMatchesDevice = (
    reservation: DeviceReservation,
    device: Pick<DeviceSummary, "hostId" | "id" | "name" | "platform" | "physical">,
  ) =>
    reservation.hostId === device.hostId &&
    (reservation.deviceId === device.id ||
      (!device.physical &&
        device.platform === "android" &&
        reservation.platform === "android" &&
        reservation.deviceName === device.name));

  const statePubSub = yield* PubSub.unbounded<DeviceServiceState>();
  const initialHosts = yield* Effect.forEach(hosts.values(), (host) => host.summary);
  let publishedHosts = new Map(hosts);
  const stateRef = yield* SynchronizedRef.make<ServiceState>({
    state: {
      supportsHostRetry: true,
      supportsToolUpdate: installTool !== undefined,
      supportsToolInspection: true,
      supportsEasHosts: true,
      supportsSimlockHosts: true,
      supportsDeviceProvisioning: true,
      hosts: initialHosts,
      hostStatus: initialSettings.enabled ? "idle" : "disabled",
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: initialSettings.onboardingCompleted,
      agentAccessEnabled: initialSettings.agentAccessEnabled,
      hubBasePath: DEVICE_HUB_ROUTE_PREFIX,
      revision: 0,
    },
  });

  const launcherLock = yield* Semaphore.make(1);
  /** Launchers bound since startup, by agent-device session. */
  const boundLaunchers = new Map<string, string>();
  /** Launchers on a session the host leases to every thread; the host ends it, not a retiring thread. */
  const hostSessionLaunchers = new Set<string>();
  // Binding and pruning read sessions under the lock, so neither acts on a session list the other has outdated.
  // A retired session's agent-device session ends before its launcher goes, and a reopen of the same
  // device waits for the lock, so the close cannot end the reopened session.
  const pruneLaunchers = launcherLock.withPermit(
    Effect.gen(function* () {
      if (!launchers) return;
      const { state } = yield* SynchronizedRef.get(stateRef);
      const live = new Set(
        yield* Effect.forEach(state.sessions, (session) =>
          agentDeviceSession(session.threadId, session.hostId, session.deviceId),
        ).pipe(Effect.provideService(Digest.Digest, digest)),
      );
      const retired = [...boundLaunchers].filter(([session]) => !live.has(session));
      for (const [session] of retired) boundLaunchers.delete(session);
      const ending = retired.filter(([session]) => !hostSessionLaunchers.delete(session));
      const release = launchers.release;
      if (release)
        yield* Effect.forEach(ending, ([, launcher]) => release(launcher), {
          concurrency: "unbounded",
          discard: true,
        });
      yield* launchers.prune(live);
    }),
  );

  const releaseLaunchers = (sessions: ReadonlyArray<DeviceSession>) =>
    launcherLock.withPermit(
      Effect.forEach(
        sessions,
        (session) =>
          Effect.gen(function* () {
            const name = yield* agentDeviceSession(
              session.threadId,
              session.hostId,
              session.deviceId,
            ).pipe(Effect.provideService(Digest.Digest, digest));
            const launcher = boundLaunchers.get(name);
            if (!launcher || hostSessionLaunchers.has(name) || !launchers?.release) return;
            yield* launchers.release(launcher);
            boundLaunchers.delete(name);
          }),
        { discard: true },
      ),
    );

  // Uninterruptible so a committed retirement always prunes, even if its caller is cancelled.
  const publish = (update: (state: DeviceServiceState) => DeviceServiceState) =>
    SynchronizedRef.modifyEffect(stateRef, ({ state }) => {
      const next = { ...update(state), revision: state.revision + 1 };
      const retired = state.sessions.some((session) => !next.sessions.includes(session));
      return PubSub.publish(statePubSub, next).pipe(
        Effect.as([{ next, retired }, { state: next }] as const),
      );
    }).pipe(
      Effect.tap(({ retired }) => (retired ? pruneLaunchers : Effect.void)),
      Effect.map(({ next }) => next),
      Effect.uninterruptible,
    );

  const resolveHost = Effect.fn("DeviceService.resolveHost")(function* (
    hostId: DeviceHostId | undefined,
  ) {
    const id = hostId ?? LOCAL_DEVICE_HOST_ID;
    const host = hosts.get(id);
    if (!host) {
      return yield* new DeviceHostUnavailableError({ hostId: id, reason: "Unknown host." });
    }
    return host;
  });

  interface ListingFailure {
    readonly detail: string;
    readonly androidIncomplete: boolean;
  }

  // Readiness phases replace the shown detail; this restores an incomplete listing's cause once ready.
  const discoveryDetails = new Map<DeviceHostId, string>();
  // Tracks the last failed or incomplete device listing per host separately from readiness so a
  // later readiness check or agent-config error cannot mask a stale device list.
  const failedListings = new Map<DeviceHostId, ListingFailure>();
  const listingRevisions = new Map<DeviceHostId, number>();
  // A listing that started before the last published one must not replace it: it can
  // predate a boot and show the booted emulator as its stopped AVD again.
  let listingStarts = 0;
  const publishedListingStarts = new Map<DeviceHostId, number>();

  const recordListingFailure = (
    host: DeviceHost.DeviceHost["Service"],
    detail: string,
    startedAt: number,
  ) =>
    lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (
          (yield* readDeviceSettings).enabled &&
          hosts.get(host.id) === host &&
          (listingRevisions.get(host.id) ?? 0) === startedAt
        ) {
          failedListings.set(host.id, { detail, androidIncomplete: true });
        }
      }),
    );

  const setHostStatus = (
    hostId: DeviceHostId,
    status: DeviceServiceState["hostStatuses"][string],
  ) =>
    Effect.suspend(() =>
      !hosts.has(hostId)
        ? SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state))
        : publish((state) => {
            const previous = state.hostStatuses[hostId];
            const detail =
              status.detail ??
              (status.status === "ready" &&
              (previous?.incompletePlatforms || previous?.androidDiscoveryIncomplete)
                ? discoveryDetails.get(hostId)
                : undefined);
            return {
              ...state,
              ...(hostId === LOCAL_DEVICE_HOST_ID
                ? { hostStatus: status.status, hostStatusDetail: detail }
                : {}),
              hostStatuses: {
                ...state.hostStatuses,
                [hostId]: {
                  ...(previous?.androidDiscoveryIncomplete
                    ? { androidDiscoveryIncomplete: true }
                    : {}),
                  ...(previous?.incompletePlatforms
                    ? { incompletePlatforms: previous.incompletePlatforms }
                    : {}),
                  ...status,
                  ...(detail ? { detail } : {}),
                },
              },
            };
          }),
    );

  const readiness: DeviceService["Service"]["readiness"] = Effect.fn("DeviceService.readiness")(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      if (!(yield* readDeviceSettings).enabled) {
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason:
            "Device support is off. Enable it in the Device panel before installing or starting device tools.",
        });
      }
      const ready = yield* host
        .ensureReady((status, detail) =>
          setHostStatus(host.id, { status, detail }).pipe(Effect.asVoid),
        )
        .pipe(
          Effect.tapError((error) =>
            setHostStatus(host.id, {
              status: "failed",
              detail:
                (error._tag === "DeviceHostError" && actionableHostFailure(error)) || error.message,
            }),
          ),
          Effect.mapError(
            (error) =>
              new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason:
                  error._tag === "NodeRuntimeUnavailableError"
                    ? nodeRuntimeUnavailableMessage("Local device support")
                    : (actionableHostFailure(error) ??
                      `Device support failed during ${error.step}.`),
                cause: error,
              }),
          ),
        );
      if (hosts.get(host.id) !== host)
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason: "Host configuration changed. Retry the operation.",
        });
      const { state } = yield* SynchronizedRef.get(stateRef);
      if (state.hostStatuses[host.id]?.status !== "ready") {
        yield* setHostStatus(host.id, { status: "ready" });
      }
      return { hostId: host.id, ...ready };
    },
    lifecycleLock.withPermit,
  );

  const readinessIfSupported: DeviceService["Service"]["readinessIfSupported"] = Effect.fn(
    "DeviceService.readinessIfSupported",
  )(function* (hostId) {
    if (!(yield* readDeviceSettings).enabled) return null;
    const host = yield* resolveHost(hostId);
    const summary = yield* host.summary;
    if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
      return null;
    return yield* readiness(host.id);
  });

  const agentReadinessIfSupported: DeviceService["Service"]["agentReadinessIfSupported"] =
    Effect.fn("DeviceService.agentReadinessIfSupported")(function* (hostId) {
      const deviceSettings = yield* readDeviceSettings;
      if (!deviceSettings.enabled || !deviceSettings.agentAccessEnabled) return null;
      const host = yield* resolveHost(hostId);
      const summary = yield* host.summary;
      if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
        return null;
      const ready = yield* host
        .ensureAgentReady((phase, detail) =>
          setHostStatus(host.id, { status: phase, detail }).pipe(Effect.asVoid),
        )
        .pipe(
          Effect.tapError((error) =>
            setHostStatus(host.id, {
              status: "failed",
              detail:
                (error._tag === "DeviceHostError" && actionableHostFailure(error)) || error.message,
            }),
          ),
          Effect.mapError(
            (error) =>
              new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason:
                  error._tag === "NodeRuntimeUnavailableError"
                    ? nodeRuntimeUnavailableMessage("Local device support")
                    : error._tag === "DeviceHostTimeoutError"
                      ? `Agent tools did not start within ${error.timeoutMs} ms.`
                      : error._tag === "AgentDeviceStartError"
                        ? error.message
                        : (actionableHostFailure(error) ??
                          `Device support failed during ${error.step}.`),
                cause: error,
              }),
          ),
        );
      const hostSummaries = yield* Effect.forEach(hosts.values(), (candidate) => candidate.summary);
      yield* publish((state) => ({ ...state, hosts: hostSummaries }));
      yield* setHostStatus(host.id, { status: "ready" });
      return { hostId: host.id, ...ready };
    }, lifecycleLock.withPermit);

  const currentReadiness: DeviceService["Service"]["currentReadiness"] = (hostId) =>
    resolveHost(hostId).pipe(
      Effect.flatMap((host) =>
        host.current.pipe(Effect.map((ready) => (ready ? { hostId: host.id, ...ready } : null))),
      ),
      Effect.orElseSucceed(() => null),
    );

  const fetchDevices = Effect.fn("DeviceService.fetchDevices")(function* (ready: DeviceReadiness) {
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } =
      yield* ready.devices.list;
    return {
      devices: devices.map((device): DeviceSummary => ({ ...device, hostId: ready.hostId })),
      detail,
      androidDiscoveryIncomplete,
      incompletePlatforms: incompletePlatforms ?? [],
    };
  });

  const refresh = Effect.fn("DeviceService.refresh")(function* (ready: DeviceReadiness) {
    const host = hosts.get(ready.hostId);
    // A session opened while the listing ran is on a device the listing could
    // not have seen yet; only sessions from before it can be pruned by it.
    const sessionKey = (session: DeviceSession) =>
      `${session.hostId}\u0000${session.deviceId}\u0000${session.threadId}\u0000${session.openedAt}`;
    const before = new Set((yield* SynchronizedRef.get(stateRef)).state.sessions.map(sessionKey));
    const startedAt = listingRevisions.get(ready.hostId) ?? 0;
    const listingStart = ++listingStarts;
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } =
      yield* fetchDevices(ready).pipe(
        Effect.tapError((error) =>
          host ? recordListingFailure(host, error.message, startedAt) : Effect.void,
        ),
      );
    const hostSummaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled || !host || hosts.get(ready.hostId) !== host)
          return (yield* SynchronizedRef.get(stateRef)).state;
        if (listingStart < (publishedListingStarts.get(ready.hostId) ?? 0))
          return (yield* SynchronizedRef.get(stateRef)).state;
        publishedListingStarts.set(ready.hostId, listingStart);
        listingRevisions.set(ready.hostId, (listingRevisions.get(ready.hostId) ?? 0) + 1);
        if (incompletePlatforms.length > 0 || androidDiscoveryIncomplete) {
          failedListings.set(ready.hostId, {
            detail: detail ?? "Device listing was incomplete.",
            androidIncomplete:
              incompletePlatforms.includes("android") || androidDiscoveryIncomplete === true,
          });
          if (detail) discoveryDetails.set(ready.hostId, detail);
          else discoveryDetails.delete(ready.hostId);
        } else {
          failedListings.delete(ready.hostId);
          discoveryDetails.delete(ready.hostId);
        }
        return yield* publish((state) => ({
          ...state,
          hosts: hostSummaries,
          ...(ready.hostId === LOCAL_DEVICE_HOST_ID ? { hostStatusDetail: detail } : {}),
          devices: [
            ...state.devices.filter(
              (device) =>
                device.hostId !== ready.hostId || incompletePlatforms.includes(device.platform),
            ),
            ...devices.filter((device) => !incompletePlatforms.includes(device.platform)),
          ],
          // A host that ends devices itself (Expo stops sessions at their limits)
          // leaves sessions on devices it no longer lists with nothing to stream.
          // Other hosts can miss a device for one listing, so theirs stay.
          sessions: ready.devices.endsDevices
            ? state.sessions.filter(
                (session) =>
                  session.hostId !== ready.hostId ||
                  !before.has(sessionKey(session)) ||
                  devices.some((device) => device.id === session.deviceId),
              )
            : state.sessions,
          hostStatuses: {
            ...state.hostStatuses,
            [ready.hostId]: {
              status: "ready",
              ...(detail ? { detail } : {}),
              ...(androidDiscoveryIncomplete ? { androidDiscoveryIncomplete } : {}),
              ...(incompletePlatforms.length > 0 ? { incompletePlatforms } : {}),
            },
          },
        }));
      }),
    );
  });

  const list: DeviceService["Service"]["list"] = Effect.gen(function* () {
    if (!(yield* readDeviceSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
    yield* Effect.forEach(
      hosts.values(),
      (host) => {
        const startedAt = listingRevisions.get(host.id) ?? 0;
        return Effect.gen(function* () {
          const ready = yield* readinessIfSupported(host.id);
          if (ready) yield* refresh(ready);
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const detail =
                error._tag === "DeviceHostUnavailableError" ? error.reason : error.message;
              if (error._tag === "DeviceHostUnavailableError") {
                yield* recordListingFailure(host, detail, startedAt);
              }
              return yield* setHostStatus(host.id, { status: "failed", detail });
            }),
          ),
        );
      },
      { concurrency: 4 },
    );
    return (yield* SynchronizedRef.get(stateRef)).state;
  }).pipe(Effect.withSpan("DeviceService.list"));

  const inspect = Effect.gen(function* () {
    yield* Effect.forEach(
      hosts.values(),
      (host) =>
        Effect.gen(function* () {
          const result = yield* (host.inspect ?? host.summary).pipe(Effect.result);
          if (hosts.get(host.id) !== host) return;
          if (result._tag === "Failure") {
            yield* publish((state) => ({
              ...state,
              hosts: state.hosts.map((value) =>
                value.id === host.id
                  ? {
                      ...value,
                      toolInspectionError:
                        "Cannot check versions. Reconnect the host and check again. Installed tools have not been changed.",
                    }
                  : value,
              ),
            }));
            return;
          }
          yield* publish((state) => ({
            ...state,
            hosts: state.hosts.map((value) => (value.id === host.id ? result.success : value)),
          }));
        }),
      { concurrency: 4 },
    );
    return (yield* SynchronizedRef.get(stateRef)).state;
  });

  const retryHost: DeviceService["Service"]["retryHost"] = Effect.fn("DeviceService.retryHost")(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      if (!(yield* readDeviceSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
      let agentFailed = false;
      const startedAt = listingRevisions.get(hostId) ?? 0;
      yield* Effect.gen(function* () {
        const ready =
          (yield* agentReadinessIfSupported(hostId).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                agentFailed = true;
              }),
            ),
          )) ?? (yield* readinessIfSupported(hostId));
        if (ready) yield* refresh(ready);
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const detail =
              error._tag === "DeviceHostUnavailableError" ? error.reason : error.message;
            if (!agentFailed && error._tag === "DeviceHostUnavailableError") {
              yield* recordListingFailure(host, detail, startedAt);
            }
            return yield* setHostStatus(hostId, { status: "failed", detail });
          }),
        ),
      );
      return (yield* SynchronizedRef.get(stateRef)).state;
    },
  );

  const configure: DeviceService["Service"]["configure"] = Effect.fn("DeviceService.configure")(
    function* (input) {
      const currentSettings = yield* readDeviceSettings;
      const nextEnabled = input.enabled ?? currentSettings.enabled;
      const nextAgentAccess = input.agentAccessEnabled ?? currentSettings.agentAccessEnabled;
      yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          yield* settings
            .updateSettings({
              ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
              ...(input.agentAccessEnabled === undefined
                ? {}
                : { enableAgentDeviceAccess: input.agentAccessEnabled }),
              ...(input.onboardingCompleted === undefined
                ? {}
                : { deviceOnboardingCompleted: input.onboardingCompleted }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new DeviceOperationError({
                    operation: "configure",
                    reason: "settings_failed",
                    cause,
                  }),
              ),
            );
          if (!nextEnabled) {
            yield* Effect.forEach(hosts.values(), (host) => host.stop, { discard: true });
            failedListings.clear();
            discoveryDetails.clear();
          } else if (input.agentAccessEnabled === false) {
            yield* Effect.forEach(hosts.values(), (host) => host.stopAgent, { discard: true });
          }
          yield* publish((state) => ({
            ...state,
            hostStatus: nextEnabled ? "idle" : "disabled",
            hostStatusDetail: undefined,
            hostStatuses: {},
            devices: nextEnabled ? state.devices : [],
            sessions: nextEnabled ? state.sessions : [],
            bootingDevices: nextEnabled ? state.bootingDevices : [],
            agentAccessEnabled: nextAgentAccess,
            onboardingCompleted: input.onboardingCompleted ?? state.onboardingCompleted,
          }));
        }),
      );
      if (nextEnabled && nextAgentAccess && input.agentAccessEnabled === true) {
        yield* agentReadinessIfSupported();
      }
      return yield* list;
    },
  );

  const findDevice = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
  ): DeviceSummary | undefined =>
    state.devices.find((device) => device.hostId === hostId && device.id === deviceId);

  const namedHost = (state: DeviceServiceState, id: DeviceHostId) => ({
    id,
    label: state.hosts.find((host) => host.id === id)?.label,
  });

  const incompletePlatformDetail = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    platform: DevicePlatform,
  ): string | undefined => {
    const status = state.hostStatuses[hostId];
    if (
      status?.incompletePlatforms?.includes(platform) ||
      (platform === "android" && status?.androidDiscoveryIncomplete === true)
    ) {
      return status.detail ?? "Device listing was incomplete.";
    }
    return undefined;
  };

  const missingAfterRefresh = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ) => {
    const detail = incompletePlatformDetail(state, hostId, platform);
    return Effect.fail(
      detail === undefined
        ? new DeviceNotFoundError({ hostId, deviceId })
        : new DeviceOperationError({
            operation: "list",
            reason: "request_failed",
            cause: new DeviceListFailedError({
              deviceId,
              hosts: [{ ...namedHost(state, hostId), detail }],
            }),
          }),
    );
  };

  const findDeviceOrBootedAvd = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ): DeviceSummary | undefined => {
    const exact = findDevice(state, hostId, deviceId);
    if (exact || platform !== "android") return exact;
    if (incompletePlatformDetail(state, hostId, "android") !== undefined) {
      return undefined;
    }
    const byAvdName = state.devices.filter(
      (device) =>
        device.hostId === hostId &&
        device.platform === "android" &&
        !device.physical &&
        device.booted &&
        device.name === deviceId,
    );
    return byAvdName.length === 1 ? byAvdName[0] : undefined;
  };

  const ensurePlatform = Effect.fn("DeviceService.ensurePlatform")(function* (
    host: DeviceHost.DeviceHost["Service"],
    platform: DevicePlatform,
  ) {
    const availability = yield* host.platformAvailability(platform);
    if (!availability.available) {
      return yield* new DevicePlatformUnavailableError({
        hostId: host.id,
        platform,
        reason: availability.reason ?? "Platform toolchain missing.",
      });
    }
  });

  const open: DeviceService["Service"]["open"] = Effect.fn("DeviceService.open")(
    function* (input, context) {
      const host = yield* resolveHost(input.hostId);
      yield* ensurePlatform(host, input.platform);
      const ready = yield* readiness(host.id);
      let state = yield* refresh(ready);
      let device = findDeviceOrBootedAvd(state, host.id, input.deviceId, input.platform);
      if (!device) {
        return yield* missingAfterRefresh(state, host.id, input.deviceId, input.platform);
      }
      if (
        [...reservations].some(
          (reservation) =>
            (reservation.kind === "create" || reservation.kind === "remove") &&
            reservationMatchesDevice(reservation, device),
        )
      ) {
        return yield* new DeviceOperationError({
          operation: "open",
          reason: "device_busy",
          cause: device.id,
        });
      }
      // Hosts that route their own streams never encode emulator video with serve-emu's ffmpeg.
      if (device.platform === "android" && !device.physical && !ready.upstream) {
        // Resolve the override on the device host the way its hub does.
        const encoders = yield* ready.run(ready.nodePath, [
          "-e",
          `const { spawnSync } = require("node:child_process");
  const result = spawnSync(process.env.SERVE_EMU_FFMPEG?.trim() || "ffmpeg", ["-hide_banner", "-encoders"], {
    stdio: "inherit", timeout: 10000, killSignal: "SIGKILL",
  });
  process.exitCode = result.error ? 1 : (result.status ?? 1);`,
        ]);
        if (encoders.code !== 0) {
          return yield* new DevicePlatformUnavailableError({
            hostId: host.id,
            platform: "android",
            reason:
              "Android emulator video needs working ffmpeg with the libx264 encoder. Install it on the device host's PATH or set SERVE_EMU_FFMPEG there, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
          });
        }
        if (!/^\s*V\S*[ \t]+libx264(?:[ \t]|$)/m.test(`${encoders.stdout}\n${encoders.stderr}`)) {
          return yield* new DevicePlatformUnavailableError({
            hostId: host.id,
            platform: "android",
            reason:
              "Android emulator video needs the libx264 encoder. Install an ffmpeg build that includes libx264 on the device host, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
          });
        }
      }
      let bootingEntry: (DeviceSummary & { readonly threadId: ThreadId }) | undefined;
      const clearBooting = (current: DeviceServiceState) =>
        bootingEntry
          ? (current.bootingDevices ?? []).filter((entry) => entry !== bootingEntry)
          : current.bootingDevices;

      let activeDevice = device;
      return yield* Effect.gen(function* () {
        if (!activeDevice.booted && input.boot !== false) {
          const nextBooting: DeviceSummary & { readonly threadId: ThreadId } = {
            ...activeDevice,
            threadId: input.threadId,
          };
          bootingEntry = nextBooting;
          yield* publish((current) => ({
            ...current,
            bootingDevices: [
              ...(current.bootingDevices ?? []).filter(
                (entry) =>
                  entry.threadId !== nextBooting.threadId ||
                  entry.hostId !== nextBooting.hostId ||
                  entry.id !== nextBooting.id,
              ),
              nextBooting,
            ],
          }));
          const bootedId = yield* ready.devices.boot(activeDevice, context);
          state = yield* refresh(ready);
          const bootedPlatform = activeDevice.platform;
          const status = state.hostStatuses[host.id];
          // Retained entries predate the boot, so only a complete listing confirms the booted device.
          const refreshedDevice = status?.incompletePlatforms?.includes(bootedPlatform)
            ? undefined
            : bootedPlatform === "android" && status?.androidDiscoveryIncomplete === true
              ? findDevice(state, host.id, bootedId)
              : (findDevice(state, host.id, bootedId) ??
                findDevice(state, host.id, activeDevice.id));
          if (!refreshedDevice) {
            return yield* missingAfterRefresh(state, host.id, bootedId, bootedPlatform);
          }
          activeDevice = refreshedDevice;
        } else if (activeDevice.booted) {
          yield* ready.devices.attach(activeDevice);
        }
        if (hosts.get(host.id) !== host)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason: "Host configuration changed. Retry the operation.",
          });
        const openedAt = DateTime.formatIso(yield* DateTime.now);
        const session: DeviceSession = {
          threadId: input.threadId,
          hostId: host.id,
          deviceId: activeDevice.id,
          ...(activeDevice.id === input.deviceId ? {} : { openedAs: input.deviceId }),
          platform: activeDevice.platform,
          openedAt,
        };
        yield* lifecycleLock.withPermit(
          Effect.gen(function* () {
            if (!(yield* readDeviceSettings).enabled)
              return yield* new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason: "Device support was turned off while the device was opening.",
              });
            if (
              [...reservations].some(
                (reservation) =>
                  reservation.kind === "remove" &&
                  reservationMatchesDevice(reservation, activeDevice),
              )
            ) {
              return yield* new DeviceOperationError({
                operation: "open",
                reason: "device_busy",
                cause: activeDevice.id,
              });
            }
            yield* publish((current) => {
              const replaced = current.sessions.find(
                (existing) =>
                  existing.threadId === session.threadId &&
                  existing.hostId === session.hostId &&
                  existing.deviceId === session.deviceId,
              );
              // Reopening by the booted id keeps the id the device was first opened as.
              const openedAs = session.openedAs ?? replaced?.openedAs;
              return {
                ...current,
                bootingDevices: clearBooting(current),
                sessions: [
                  ...current.sessions.filter((existing) => existing !== replaced),
                  openedAs === undefined ? session : { ...session, openedAs },
                ],
              };
            });
          }),
        );
        return session;
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && bootingEntry
            ? publish((current) => ({ ...current, bootingDevices: clearBooting(current) })).pipe(
                Effect.asVoid,
              )
            : Effect.void,
        ),
      );
    },
  );

  const refreshAfterShutdown = (ready: DeviceReadiness) =>
    refresh(ready).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Device discovery unavailable after shutdown", { cause }),
      ),
    );

  const shutdownDevice = Effect.fn("DeviceService.shutdownDevice")(function* (
    ready: DeviceReadiness,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ) {
    yield* ready.devices.shutdown({ id: deviceId, platform });
    yield* publish((state) => ({
      ...state,
      devices: state.devices.map((device) =>
        device.hostId === ready.hostId && device.id === deviceId
          ? { ...device, booted: false }
          : device,
      ),
    }));
  });

  const close: DeviceService["Service"]["close"] = Effect.fn("DeviceService.close")(
    function* (input) {
      // Open publishes under the same lock; an old close must not release a reopened claim.
      const closing = yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          const { state } = yield* SynchronizedRef.get(stateRef);
          const inScope = state.sessions.filter(
            (session) =>
              session.threadId === input.threadId &&
              (input.hostId === undefined || session.hostId === input.hostId),
          );
          const closing =
            input.deviceId === undefined ? inScope : sessionsOpenedBy(inScope, input.deviceId);
          const ending = input.shutdown
            ? state.sessions.filter((session) =>
                closing.some(
                  (closed) =>
                    closed.hostId === session.hostId && closed.deviceId === session.deviceId,
                ),
              )
            : closing;
          for (const session of ending) {
            const host = yield* resolveHost(session.hostId);
            const ready = yield* host.current;
            // A lost SSH tunnel does not establish that the remote daemon stopped.
            if (!ready && (yield* host.summary).kind === "ssh")
              return yield* new DeviceHostUnavailableError({
                hostId: session.hostId,
                hostLabel: host.label,
                reason: "Device host is reconnecting. Retry close after it reconnects.",
              });
            if (ready?.releaseAgentSession) {
              const name = yield* agentDeviceSession(
                session.threadId,
                session.hostId,
                session.deviceId,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              yield* ready.releaseAgentSession(name, session.deviceId);
            }
          }
          if (input.shutdown) yield* releaseLaunchers(ending);
          if (input.shutdown) {
            for (const session of closing) {
              const ready = yield* currentReadiness(session.hostId);
              if (!ready)
                return yield* new DeviceHostUnavailableError({
                  hostId: session.hostId,
                  reason: "Device host is not running. Reconnect before retrying close.",
                });
              yield* shutdownDevice(ready, session.deviceId, session.platform);
            }
          }
          yield* publish((current) => ({
            ...current,
            sessions: current.sessions.filter((session) => !ending.includes(session)),
          }));
          return closing;
        }),
      );
      if (input.shutdown)
        yield* Effect.forEach(
          closing,
          (session) =>
            currentReadiness(session.hostId).pipe(
              Effect.flatMap((ready) => (ready ? refreshAfterShutdown(ready) : Effect.void)),
            ),
          { discard: true },
        );
    },
  );

  // Sessions retire before the power-off, while their agent-device sessions can still close the app;
  // agent-device keeps a claim whose app close fails.
  const shutdown: DeviceService["Service"]["shutdown"] = Effect.fn("DeviceService.shutdown")(
    function* (input) {
      const host = yield* resolveHost(input.hostId);
      yield* publish((current) => ({
        ...current,
        sessions: current.sessions.filter(
          (session) => !(session.hostId === host.id && session.deviceId === input.deviceId),
        ),
      }));
      const ready = yield* readiness(host.id);
      yield* shutdownDevice(ready, input.deviceId, input.platform);
      yield* refreshAfterShutdown(ready);
    },
  );

  const createOptions: DeviceService["Service"]["createOptions"] = Effect.fn(
    "DeviceService.createOptions",
  )(function* (input) {
    const host = yield* resolveHost(input.hostId);
    const ready = yield* readiness(host.id);
    if (!ready.devices.createOptions) {
      return { hostId: host.id, ios: { runtimes: [] }, android: { runtimes: [] } };
    }
    const options = yield* ready.devices.createOptions;
    return { hostId: host.id, ...options };
  });

  const createDeviceOnDisk = Effect.fn("DeviceService.createDeviceOnDisk")(function* (
    ready: DeviceReadiness,
    input: DeviceCreateInput,
  ) {
    if (!ready.devices.create) {
      return yield* unsupportedProvisioning("create", input.platform);
    }
    const state = yield* refresh(ready);
    const platformDevices = state.devices.filter(
      (device) => device.hostId === ready.hostId && device.platform === input.platform,
    );
    let sourceDevice: DeviceSummary | undefined;
    if (input.sourceDeviceId !== undefined) {
      const candidate = findDeviceOrBootedAvd(
        state,
        ready.hostId,
        input.sourceDeviceId,
        input.platform,
      );
      sourceDevice = candidate?.platform === input.platform ? candidate : undefined;
      if (!sourceDevice) {
        return yield* new DeviceNotFoundError({
          hostId: ready.hostId,
          deviceId: input.sourceDeviceId,
        });
      }
      if (sourceDevice.physical) {
        return yield* unsupportedProvisioning("create", input.platform);
      }
    } else if (!input.runtime && !input.deviceType) {
      const virtualDevices = platformDevices.filter((device) => !device.physical);
      sourceDevice =
        virtualDevices.find((device) => !isManagedParallelDevice(device)) ?? virtualDevices[0];
    }
    const existingNames = new Set(
      platformDevices.flatMap((device) =>
        device.platform === "android" && !device.booted ? [device.name, device.id] : [device.name],
      ),
    );
    let name: string;
    if (input.name !== undefined) {
      const taken = new Set([...existingNames].map((entry) => entry.toLowerCase()));
      if (taken.has(input.name.toLowerCase())) {
        return yield* new DeviceOperationError({
          operation: "create",
          reason: "name_conflict",
          cause: input.name,
        });
      }
      name = input.name;
    } else {
      const baseName = sourceDevice?.name ?? (input.platform === "android" ? "Android" : "iPhone");
      name = nextParallelDeviceName(baseName, input.platform, existingNames);
    }
    const created = yield* ready.devices.create({
      platform: input.platform,
      name,
      runtime: input.runtime,
      deviceType: input.deviceType,
      sourceDeviceId: sourceDevice?.id,
      sourceDeviceName: sourceDevice?.name,
    });
    const afterCreate = yield* refresh(ready);
    const listed =
      findDevice(afterCreate, ready.hostId, DeviceId.make(created.id)) ??
      ({ ...created, hostId: ready.hostId } satisfies DeviceSummary);
    return listed;
  });

  const create: DeviceService["Service"]["create"] = Effect.fn("DeviceService.create")(
    function* (input) {
      const host = yield* resolveHost(input.hostId);
      yield* ensurePlatform(host, input.platform);
      const ready = yield* readiness(host.id);
      if (input.boot === false) {
        return yield* createLock.withPermit(createDeviceOnDisk(ready, input));
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const created = yield* allocationLock.withPermit(
            createLock.withPermit(
              Effect.gen(function* () {
                const device = yield* createDeviceOnDisk(ready, input);
                // Hold a create reservation before releasing `allocationLock` / `createLock` so
                // concurrent `allocateForThread` / `open` / `remove` cannot claim or delete it mid-boot.
                const reservation: DeviceReservation = {
                  token: Symbol("device-create-boot"),
                  kind: "create",
                  hostId: device.hostId,
                  deviceId: device.id,
                  deviceName: device.name,
                  platform: device.platform,
                };
                yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    reservations.add(reservation);
                  }),
                  () =>
                    Effect.sync(() => {
                      reservations.delete(reservation);
                    }),
                );
                return device;
              }),
            ),
          );
          const bootedId = yield* ready.devices.boot(created);
          const afterBoot = yield* refresh(ready);
          return (
            findDevice(afterBoot, ready.hostId, DeviceId.make(bootedId)) ??
            findDevice(afterBoot, ready.hostId, created.id) ?? {
              ...created,
              id: DeviceId.make(bootedId),
              booted: true,
            }
          );
        }),
      );
    },
  );

  const hasAgentClaim = (session: DeviceSession) =>
    agentDeviceSession(session.threadId, session.hostId, session.deviceId).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.map((name) => boundLaunchers.has(name) && !hostSessionLaunchers.has(name)),
    );

  const remove: DeviceService["Service"]["remove"] = Effect.fn("DeviceService.remove")(
    function* (input, guard) {
      const host = yield* resolveHost(input.hostId);
      const ready = yield* readiness(host.id);
      if (!ready.devices.remove) {
        return yield* unsupportedProvisioning("remove", input.platform);
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { device, ending } = yield* allocationLock.withPermit(
            Effect.gen(function* () {
              let state = yield* refresh(ready);
              const candidate = findDeviceOrBootedAvd(
                state,
                host.id,
                input.deviceId,
                input.platform,
              );
              const device = candidate?.platform === input.platform ? candidate : undefined;
              if (!device) {
                return yield* new DeviceNotFoundError({
                  hostId: host.id,
                  deviceId: input.deviceId,
                });
              }
              if (device.physical) {
                return yield* unsupportedProvisioning("remove", input.platform);
              }
              const reserved = [...reservations].some((reservation) =>
                reservationMatchesDevice(reservation, device),
              );
              const booting = (state.bootingDevices ?? []).some(
                (entry) =>
                  entry.hostId === host.id &&
                  (entry.id === device.id ||
                    (device.platform === "android" && entry.name === device.name)),
              );
              if (reserved || booting) {
                return yield* new DeviceOperationError({
                  operation: "remove",
                  reason: "device_busy",
                  cause: device.id,
                });
              }
              if (guard) {
                const activeHolders: Array<ThreadId> = [];
                for (const session of state.sessions) {
                  if (
                    session.threadId === guard.threadId ||
                    session.hostId !== host.id ||
                    session.deviceId !== device.id
                  ) {
                    continue;
                  }
                  const active = yield* guard.isThreadActive(session.threadId);
                  if (active) {
                    activeHolders.push(session.threadId);
                    continue;
                  }
                  if (yield* hasAgentClaim(session)) {
                    const released = yield* releaseIdleClaim(
                      session,
                      guard
                        .isThreadActive(session.threadId)
                        .pipe(Effect.map((running) => !running)),
                    ).pipe(Effect.orElseSucceed(() => false));
                    if (!released) activeHolders.push(session.threadId);
                  }
                }
                if (activeHolders.length > 0) {
                  return yield* new DeviceInUseError({
                    hostId: host.id,
                    deviceId: device.id,
                    deviceName: device.name,
                    holders: [...new Set(activeHolders)],
                  });
                }
                state = (yield* SynchronizedRef.get(stateRef)).state;
              }
              const removalReservation: DeviceReservation = {
                token: Symbol("device-removal"),
                kind: "remove",
                hostId: host.id,
                deviceId: device.id,
                deviceName: device.name,
                platform: device.platform,
              };
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  reservations.add(removalReservation);
                }),
                () =>
                  Effect.sync(() => {
                    reservations.delete(removalReservation);
                  }),
              );
              const ending = state.sessions.filter(
                (session) => session.hostId === host.id && session.deviceId === device.id,
              );
              return { device, ending };
            }),
          );
          for (const session of ending) {
            if (ready.releaseAgentSession) {
              const name = yield* agentDeviceSession(
                session.threadId,
                session.hostId,
                session.deviceId,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              yield* ready.releaseAgentSession(name, session.deviceId).pipe(Effect.ignore);
            }
          }
          yield* releaseLaunchers(ending);
          yield* lifecycleLock.withPermit(
            publish((current) => ({
              ...current,
              sessions: current.sessions.filter(
                (session) => !(session.hostId === host.id && session.deviceId === device.id),
              ),
            })),
          );
          yield* ready.devices.remove!({
            id: device.id,
            name: device.name,
            platform: device.platform,
            booted: device.booted,
          });
          yield* refreshAfterShutdown(ready);
        }),
      );
    },
  );

  const activeDeviceHolders: DeviceService["Service"]["activeDeviceHolders"] = Effect.fn(
    "DeviceService.activeDeviceHolders",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    const activeByThread = new Map<ThreadId, boolean>();
    const checkActive = (holderThreadId: ThreadId) => {
      const cached = activeByThread.get(holderThreadId);
      if (cached !== undefined) return Effect.succeed(cached);
      return input.isThreadActive(holderThreadId).pipe(
        Effect.tap((active) =>
          Effect.sync(() => {
            activeByThread.set(holderThreadId, active);
          }),
        ),
      );
    };
    const seen = new Set<string>();
    const holders: Array<DeviceActiveHolder> = [];
    const addHolder = (hostId: DeviceHostId, deviceId: DeviceId, threadId: ThreadId) => {
      const entryKey = `${hostId}\u0000${deviceId}\u0000${threadId}`;
      if (seen.has(entryKey)) return;
      seen.add(entryKey);
      holders.push({ hostId, deviceId, threadId });
    };
    for (const session of state.sessions) {
      if (session.threadId === input.threadId) continue;
      if (input.hostId !== undefined && session.hostId !== input.hostId) continue;
      if (yield* checkActive(session.threadId)) {
        addHolder(session.hostId, session.deviceId, session.threadId);
      }
    }
    for (const reservation of reservations) {
      if (reservation.kind !== "allocate" || reservation.threadId === undefined) continue;
      if (reservation.threadId === input.threadId) continue;
      if (input.hostId !== undefined && reservation.hostId !== input.hostId) continue;
      const matchingDevice = state.devices.find((device) =>
        reservationMatchesDevice(reservation, device),
      );
      addHolder(
        reservation.hostId,
        matchingDevice?.id ?? reservation.deviceId,
        reservation.threadId,
      );
    }
    const dedicatedHostIds = new Set(
      state.hosts
        .filter((host) => host.kind === "local" || host.kind === "ssh")
        .map((host) => host.id),
    );
    for (const booting of state.bootingDevices ?? []) {
      if (booting.threadId === input.threadId) continue;
      if (!dedicatedHostIds.has(booting.hostId)) continue;
      if (input.hostId !== undefined && booting.hostId !== input.hostId) continue;
      const matchingDevice = state.devices.find(
        (device) =>
          device.hostId === booting.hostId &&
          (device.id === booting.id ||
            (!device.physical && device.platform === "android" && device.name === booting.name)),
      );
      addHolder(booting.hostId, matchingDevice?.id ?? booting.id, booting.threadId);
    }
    return holders;
  });

  const allocateForThread: DeviceService["Service"]["allocateForThread"] = Effect.fn(
    "DeviceService.allocateForThread",
  )(function* (input) {
    const host = yield* resolveHost(input.hostId);
    yield* ensurePlatform(host, input.platform);
    const ready = yield* readiness(host.id);
    const hostSummary = yield* host.summary;
    const supportsDedicatedLease = hostSummary.kind === "local" || hostSummary.kind === "ssh";
    return yield* allocationLock.withPermit(
      Effect.gen(function* () {
        let state = yield* refresh(ready);
        const candidates = state.devices.filter(
          (device) => device.hostId === host.id && device.platform === input.platform,
        );
        // Settle idle agent claims on candidates so finished threads never trigger extra emulator
        // spawns, while leaving human-opened Device panel sessions in idle threads intact.
        const busyByDeviceId = new Map<string, Set<ThreadId>>();
        const blockedByOperation = new Set<string>();
        const recordBusy = (deviceId: string, threadId: ThreadId) => {
          const set = busyByDeviceId.get(deviceId) ?? new Set<ThreadId>();
          set.add(threadId);
          busyByDeviceId.set(deviceId, set);
        };
        const isUnavailable = (deviceId: string) =>
          busyByDeviceId.has(deviceId) || blockedByOperation.has(deviceId);
        for (const session of state.sessions) {
          if (session.threadId === input.threadId || session.hostId !== host.id) continue;
          if (!candidates.some((device) => device.id === session.deviceId)) continue;
          const active = yield* input.isThreadActive(session.threadId);
          if (active) {
            recordBusy(session.deviceId, session.threadId);
            continue;
          }
          if (yield* hasAgentClaim(session)) {
            const released = yield* releaseIdleClaim(
              session,
              input.isThreadActive(session.threadId).pipe(Effect.map((running) => !running)),
            ).pipe(Effect.orElseSucceed(() => false));
            if (!released) {
              recordBusy(session.deviceId, session.threadId);
            }
          }
        }
        state = (yield* SynchronizedRef.get(stateRef)).state;
        const freshCandidates = state.devices.filter(
          (device) => device.hostId === host.id && device.platform === input.platform,
        );
        for (const reservation of reservations) {
          if (reservation.hostId !== host.id) continue;
          if (reservation.kind === "allocate" && reservation.threadId === input.threadId) continue;
          for (const device of freshCandidates) {
            if (reservationMatchesDevice(reservation, device)) {
              if (reservation.kind === "allocate" && reservation.threadId !== undefined) {
                recordBusy(device.id, reservation.threadId);
              } else {
                // In-flight `create` / `remove` reservations block all threads, including the same thread.
                blockedByOperation.add(device.id);
              }
            }
          }
        }
        // Cloud/pool hosts (Expo, Simlock) share one catalog device id across concurrent starts,
        // so only local/SSH hosts treat another thread's in-flight boot as occupying the device.
        if (supportsDedicatedLease) {
          for (const booting of state.bootingDevices ?? []) {
            if (booting.threadId === input.threadId || booting.hostId !== host.id) continue;
            for (const device of freshCandidates) {
              if (
                device.id === booting.id ||
                (!device.physical && device.platform === "android" && device.name === booting.name)
              ) {
                recordBusy(device.id, booting.threadId);
              }
            }
          }
        }

        const reserve = (device: DeviceSummary, provisioned: boolean) => {
          if (!supportsDedicatedLease) {
            return Effect.succeed({ device, provisioned } satisfies DeviceAllocation);
          }
          const reservation: DeviceReservation = {
            token: Symbol("device-reservation"),
            kind: "allocate",
            threadId: input.threadId,
            hostId: device.hostId,
            deviceId: device.id,
            deviceName: device.name,
            platform: device.platform,
          };
          return Effect.acquireRelease(
            Effect.sync(() => {
              reservations.add(reservation);
              return { device, provisioned } satisfies DeviceAllocation;
            }),
            () =>
              Effect.sync(() => {
                reservations.delete(reservation);
              }),
          );
        };

        // 0. If the caller named a preferred device (with `isolated: true`) and it is free, claim it.
        const preferredDevice =
          input.preferredDeviceId === undefined
            ? undefined
            : findDeviceOrBootedAvd(state, host.id, input.preferredDeviceId, input.platform);
        if (
          preferredDevice &&
          preferredDevice.platform === input.platform &&
          !isUnavailable(preferredDevice.id)
        ) {
          return yield* reserve(preferredDevice, false);
        }

        // 1. Prefer a device this thread already has open (unless it is shared with another active thread).
        const ownSession = state.sessions.find(
          (session) =>
            session.threadId === input.threadId &&
            session.hostId === host.id &&
            session.platform === input.platform &&
            !isUnavailable(session.deviceId),
        );
        if (ownSession) {
          const ownDevice = freshCandidates.find((device) => device.id === ownSession.deviceId);
          if (ownDevice) return yield* reserve(ownDevice, false);
        }

        const virtualCandidates = freshCandidates.filter((device) => !device.physical);
        const freeVirtual = virtualCandidates.filter((device) => !isUnavailable(device.id));
        if (freeVirtual.length > 0) {
          // 2. Prefer an already-booted free virtual device, then a stopped non-managed base device,
          // then an existing Harpia parallel pool slot for fast reuse.
          const picked =
            freeVirtual.find((device) => device.booted) ??
            freeVirtual.find((device) => !isManagedParallelDevice(device)) ??
            freeVirtual[0]!;
          return yield* reserve(picked, false);
        }

        // 3. On physical-only setups (no virtual devices on this platform), use a free connected phone.
        const freePhysical = freshCandidates.filter(
          (device) => device.physical && !isUnavailable(device.id),
        );
        if (
          virtualCandidates.length === 0 &&
          input.sourceDeviceId === undefined &&
          freePhysical.length > 0
        ) {
          return yield* reserve(freePhysical[0]!, false);
        }

        // 4. If no virtual device is free and provisioning is supported & enabled, create a parallel slot.
        const canProvision = input.allowProvision !== false && ready.devices.create !== undefined;
        const holderThreads = [...new Set([...busyByDeviceId.values()].flatMap((set) => [...set]))];
        if (canProvision) {
          const { maxParallelManagedDevices } = yield* readDeviceSettings;
          const managedCount = virtualCandidates.filter((device) =>
            isManagedParallelDevice(device),
          ).length;
          if (maxParallelManagedDevices === 0 || managedCount >= maxParallelManagedDevices) {
            if (freshCandidates.length === 0) {
              return yield* new DeviceNotFoundError({
                hostId: host.id,
                deviceId: DeviceId.make(input.platform),
              });
            }
            return yield* new DeviceParallelLimitError({
              hostId: host.id,
              hostLabel: host.label,
              platform: input.platform,
              limit: maxParallelManagedDevices,
              holders: holderThreads,
            });
          }
          const preferredVirtualSourceId =
            preferredDevice &&
            !preferredDevice.physical &&
            preferredDevice.platform === input.platform
              ? preferredDevice.id
              : undefined;
          const created = yield* createLock.withPermit(
            createDeviceOnDisk(ready, {
              hostId: host.id,
              platform: input.platform,
              sourceDeviceId: input.sourceDeviceId ?? preferredVirtualSourceId,
              boot: false,
            }),
          );
          return yield* reserve(created, true);
        }

        // 5. Fallback for non-provisioning hosts: pick any free physical device if present.
        if (freePhysical.length > 0) {
          return yield* reserve(freePhysical[0]!, false);
        }

        if (freshCandidates.length === 0) {
          return yield* new DeviceNotFoundError({
            hostId: host.id,
            deviceId: DeviceId.make(input.platform),
          });
        }
        return yield* new DeviceParallelLimitError({
          hostId: host.id,
          hostLabel: host.label,
          platform: input.platform,
          limit: null,
          holders: holderThreads,
        });
      }),
    );
  });

  const screenshot: DeviceService["Service"]["screenshot"] = Effect.fn("DeviceService.screenshot")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      const bytes = yield* ready.devices.screenshot(device);
      const png = extractPng(bytes);
      if (png === undefined) {
        return yield* new DeviceOperationError({
          operation: "screenshot",
          reason: "hub_rejected",
          cause: `The hub returned ${bytes.length} bytes without a complete PNG.`,
        });
      }
      return { device, png };
    },
  );

  const resolveDevice = Effect.fn("DeviceService.resolveDevice")(function* (
    hostId: DeviceHostId | undefined,
    deviceId: DeviceId,
  ) {
    const host = yield* resolveHost(hostId);
    const ready = yield* readiness(host.id);
    const { state } = yield* SynchronizedRef.get(stateRef);
    const device =
      findDevice(state, host.id, deviceId) ?? findDevice(yield* refresh(ready), host.id, deviceId);
    if (!device) return yield* new DeviceNotFoundError({ hostId: host.id, deviceId });
    return { ready, device };
  });

  const detail: DeviceService["Service"]["detail"] = Effect.fn("DeviceService.detail")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      const read = yield* readDeviceDetail(ready, device.platform, device.id);
      return {
        hostId: ready.hostId,
        deviceId: device.id,
        settings: read.settings,
        foregroundApp: read.foregroundApp,
        readAt: DateTime.formatIso(yield* DateTime.now),
      };
    },
  );

  const action: DeviceService["Service"]["action"] = Effect.fn("DeviceService.action")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      yield* runDeviceAction(ready, device.platform, input);
      return yield* detail({ hostId: ready.hostId, deviceId: device.id });
    },
  );

  const sessionsForThread: DeviceService["Service"]["sessionsForThread"] = (threadId) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.map(({ state }) => state.sessions.filter((session) => session.threadId === threadId)),
    );

  const agentClaims: DeviceService["Service"]["agentClaims"] = Effect.fn(
    "DeviceService.agentClaims",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* Effect.filter(
      state.sessions.filter(
        (session) =>
          session.threadId !== input.threadId &&
          session.hostId === input.hostId &&
          session.deviceId === input.deviceId,
      ),
      (session) =>
        agentDeviceSession(session.threadId, session.hostId, session.deviceId).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.map((name) => boundLaunchers.has(name) && !hostSessionLaunchers.has(name)),
        ),
    );
  });

  const releaseIdleClaim: DeviceService["Service"]["releaseIdleClaim"] = Effect.fn(
    "DeviceService.releaseIdleClaim",
  )(function* (claim, idle) {
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        const { state } = yield* SynchronizedRef.get(stateRef);
        // Identity, not thread/host/device: a reopened session is a new claim.
        if (!state.sessions.includes(claim)) return false;
        if (!(yield* idle)) return false;
        const host = yield* resolveHost(claim.hostId);
        const ready = yield* host.current;
        if (!ready && (yield* host.summary).kind === "ssh") return false;
        if (ready?.releaseAgentSession) {
          const name = yield* agentDeviceSession(claim.threadId, claim.hostId, claim.deviceId).pipe(
            Effect.provideService(Digest.Digest, digest),
          );
          yield* ready.releaseAgentSession(name, claim.deviceId);
        }
        yield* publish((current) => ({
          ...current,
          sessions: current.sessions.filter((session) => session !== claim),
        }));
        return true;
      }),
    );
  });

  const locate = <T extends { readonly hostId: DeviceHostId }>(
    state: DeviceServiceState,
    input: { readonly hostId?: DeviceHostId | undefined; readonly deviceId: DeviceId },
    matches: ReadonlyArray<T>,
  ): Effect.Effect<Option.Option<T>, DeviceHostAmbiguousError | DeviceOnOtherHostError> => {
    const named = (id: DeviceHostId) => namedHost(state, id);
    const onHost = matches.filter(
      (match) => input.hostId === undefined || match.hostId === input.hostId,
    );
    const hostIds = [...new Set(onHost.map((match) => match.hostId))];
    if (hostIds.length === 1) return Effect.succeedSome(onHost.at(-1)!);
    if (hostIds.length > 1) {
      return Effect.fail(
        new DeviceHostAmbiguousError({ deviceId: input.deviceId, hosts: hostIds.map(named) }),
      );
    }
    const elsewhere = [...new Set(matches.map((match) => match.hostId))];
    return input.hostId !== undefined && elsewhere.length > 0
      ? Effect.fail(
          new DeviceOnOtherHostError({
            deviceId: input.deviceId,
            host: named(input.hostId),
            hosts: elsewhere.map(named),
          }),
        )
      : Effect.succeedNone;
  };

  const locateDevice: DeviceService["Service"]["locateDevice"] = Effect.fn(
    "DeviceService.locateDevice",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    const byId = state.devices.filter((device) => device.id === input.deviceId);
    if (byId.some((device) => input.hostId === undefined || device.hostId === input.hostId)) {
      return yield* locate(state, input, byId);
    }
    const scopeHosts =
      input.hostId === undefined ? state.hosts.map((host) => host.id) : [input.hostId];
    const failed = scopeHosts.flatMap((id) => {
      const failure = failedListings.get(id);
      return failure !== undefined ? [{ ...namedHost(state, id), failure }] : [];
    });
    // A shut-down AVD is listed by its name and a running one by its adb serial.
    const byAvdName = failed.some(({ failure }) => failure.androidIncomplete)
      ? []
      : state.devices.filter(
          (device) =>
            device.platform === "android" &&
            !device.physical &&
            device.booted &&
            device.name === input.deviceId,
        );
    const avdInScope = byAvdName.filter(
      (device) => input.hostId === undefined || device.hostId === input.hostId,
    );
    if (avdInScope.length > 0) {
      const located = yield* locate(state, input, avdInScope);
      // Several emulators running one AVD: its name picks none of them.
      return Option.filter(
        located,
        (device) => avdInScope.filter((other) => other.hostId === device.hostId).length === 1,
      );
    }
    // A failed or incomplete refresh keeps the previous devices, so the device may be there unlisted.
    if (failed.length > 0) {
      return yield* new DeviceListFailedError({
        deviceId: input.deviceId,
        hosts: failed.map(({ id, label, failure }) => ({ id, label, detail: failure.detail })),
      });
    }
    return yield* locate(state, input, [...byId, ...byAvdName]);
  });

  const locateSession: DeviceService["Service"]["locateSession"] = Effect.fn(
    "DeviceService.locateSession",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* locate(
      state,
      input,
      sessionsOpenedBy(
        state.sessions.filter((session) => session.threadId === input.threadId),
        input.deviceId,
      ),
    );
  });

  // Sessions live in memory, so this removes every launcher a previous run left behind.
  yield* pruneLaunchers;

  return {
    ...DeviceService.of({
      testHost,
      updateTool: Effect.fn("DeviceService.updateTool")(function (tool) {
        return lifecycleLock.withPermit(
          Effect.gen(function* () {
            if (!installTool)
              return yield* new DeviceOperationError({
                operation: "update device tool",
                reason: "request_failed",
                cause: new Error("Tool installation is unavailable in this device service."),
              });
            yield* installTool(tool);
            return yield* inspect;
          }),
        );
      }),
      retryHost,
      inspect,
      easAccount: Effect.fn("DeviceService.easAccount")(function () {
        return Effect.fail(
          new DeviceEasAccountError({
            reason: "Expo accounts are unavailable in this device service.",
          }),
        );
      }),
      simlockIdentity: Effect.fn("DeviceService.simlockIdentity")(function () {
        return Effect.fail(
          new DeviceSimlockIdentityError({
            reason: "Simlock hosts are unavailable in this device service.",
          }),
        );
      }),
      agentTarget: Effect.fn("DeviceService.agentTarget")(function* (input) {
        const host = yield* resolveHost(input.hostId);
        const ready = yield* agentReadinessIfSupported(input.hostId);
        if (!ready)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason:
              "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
          });
        const { configPath, agentDeviceId, boundSession, installDirectory } =
          yield* lifecycleLock.withPermit(
            Effect.gen(function* () {
              if (hosts.get(host.id) !== host)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  hostLabel: host.label,
                  reason: "Host configuration changed. Retry the operation.",
                });
              if (ready.devices.agentEndpoint) {
                const endpoint = yield* ready.devices.agentEndpoint(input.deviceId);
                return {
                  configPath: yield* configureAgent(input.hostId, endpoint, input.deviceId),
                  agentDeviceId: endpoint.agentDeviceId,
                  boundSession: endpoint.session,
                  installDirectory: endpoint.installDirectory,
                };
              }
              if (!ready.agentDevice)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  hostLabel: host.label,
                  reason: "This host has no agent-device daemon.",
                });
              return {
                configPath: yield* configureAgent(input.hostId, ready.agentDevice),
                agentDeviceId: input.deviceId,
                boundSession: undefined,
                installDirectory: undefined,
              };
            }),
          );
        const ownSession = yield* agentDeviceSession(
          input.threadId,
          input.hostId,
          input.deviceId,
        ).pipe(Effect.provideService(Digest.Digest, digest));
        if (boundSession) hostSessionLaunchers.add(ownSession);
        const session = boundSession ?? ownSession;
        return {
          agentDeviceId,
          session,
          args: ["--config", configPath, "--session", session],
          installDirectory,
        };
      }),
      agentLauncher: Effect.fn("DeviceService.agentLauncher")(function* ({
        targetArgs,
        ...target
      }) {
        if (!launchers)
          return yield* new DeviceHostUnavailableError({
            hostId: target.hostId,
            reason: "Agent launchers are unavailable in this device service.",
          });
        const session = yield* agentDeviceSession(
          target.threadId,
          target.hostId,
          target.deviceId,
        ).pipe(Effect.provideService(Digest.Digest, digest));
        return yield* launcherLock.withPermit(
          Effect.gen(function* () {
            const { state } = yield* SynchronizedRef.get(stateRef);
            if (
              !state.sessions.some(
                (live) =>
                  live.threadId === target.threadId &&
                  live.hostId === target.hostId &&
                  live.deviceId === target.deviceId,
              )
            )
              return Option.none();
            const launcher = yield* launchers.bind({ session, targetArgs });
            boundLaunchers.set(session, launcher);
            return Option.some(launcher);
          }),
        );
      }),
      state: SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state)),
      subscribe: PubSub.subscribe(statePubSub),
      configure,
      list,
      open,
      close,
      shutdown,
      createOptions,
      create,
      remove,
      allocateForThread,
      activeDeviceHolders,
      detail,
      action,
      screenshot,
      locateDevice,
      locateSession,
      readiness,
      readinessIfSupported,
      agentReadinessIfSupported,
      currentReadiness,
      sessionsForThread,
      agentClaims,
      releaseIdleClaim,
    }),
    setHostStatus,
    withLifecycleLock: lifecycleLock.withPermit,
    refreshHosts: Effect.gen(function* () {
      const summaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
      const unchanged = (id: DeviceHostId) =>
        hosts.has(id) && hosts.get(id) === publishedHosts.get(id);
      for (const id of failedListings.keys()) {
        if (!unchanged(id)) failedListings.delete(id);
      }
      for (const id of listingRevisions.keys()) {
        if (!unchanged(id)) listingRevisions.delete(id);
      }
      for (const id of publishedListingStarts.keys()) {
        if (!unchanged(id)) publishedListingStarts.delete(id);
      }
      for (const id of discoveryDetails.keys()) {
        if (!unchanged(id)) discoveryDetails.delete(id);
      }
      yield* publish((state) => ({
        ...state,
        hosts: summaries,
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => unchanged(id)),
        ),
        devices: state.devices.filter((device) => unchanged(device.hostId)),
        sessions: state.sessions.filter((session) => unchanged(session.hostId)),
      }));
      publishedHosts = new Map(hosts);
    }),
  };
});

/** @public */
/** @public */
export const make = Effect.gen(function* () {
  const localHost = yield* DeviceHost.DeviceHost;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const scope = yield* Scope.Scope;
  const hosts = new Map<DeviceHostId, DeviceHost.DeviceHost["Service"]>([
    [localHost.id, localHost],
  ]);
  const digest = yield* Digest.Digest;
  const configPath = (hostId: DeviceHostId, deviceId?: DeviceId) =>
    agentDeviceConfigPath(config.stateDir, hostId, path, deviceId).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
  const configureAgent = Effect.fn("DeviceService.configureAgent")(
    function* (
      hostId: DeviceHostId,
      endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
      deviceId?: DeviceId,
    ) {
      const file = yield* configPath(hostId, deviceId);
      yield* writeAgentDeviceConfig(file, endpoint);
      return file;
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({
          operation: "configure agent",
          reason: "settings_failed",
          cause,
        }),
    ),
  );
  const agentCli = resolveNodeExecutable("Device automation").pipe(
    Effect.andThen(ensureAgentDevice(config.baseDir)),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.map((tool) => tool.entryPath),
    Effect.mapError((error) =>
      error._tag === "NodeRuntimeUnavailableError"
        ? new DeviceHostUnavailableError({
            hostId: LOCAL_DEVICE_HOST_ID,
            hostLabel: LOCAL_DEVICE_HOST_LABEL,
            reason: nodeRuntimeUnavailableMessage("Device automation"),
            cause: error,
          })
        : new DeviceOperationError({
            operation: "install agent CLI",
            reason: "command_failed",
            cause: error,
          }),
    ),
  );
  const launchers: AgentDeviceLaunchers = {
    bind: Effect.fn("DeviceService.bindLauncher")(
      function* (input) {
        const entryPath = yield* agentCli;
        // The unbound launcher stays current for agents that still call it with flags.
        yield* ensureAgentDeviceShim({ entryPath, stateDir: config.stateDir });
        return yield* bindAgentDeviceLauncher({ entryPath, stateDir: config.stateDir, ...input });
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchTags({
        NodeRuntimeUnavailableError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: nodeRuntimeUnavailableMessage("Device automation"),
              cause,
            }),
          ),
        PlatformError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: "Could not prepare the agent-device launcher.",
              cause,
            }),
          ),
      }),
    ),
    prune: (live) =>
      pruneAgentDeviceLaunchers({ stateDir: config.stateDir, live }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    // Best effort: an unreachable host fails fast in the launcher's connection check, and the
    // launcher goes either way. Only a failed or timed-out close can leave the device claimed.
    release: (launcher) =>
      resolveNodeExecutable("Device automation").pipe(
        Effect.flatMap((node) =>
          runner.run({
            command: node,
            args: [path.join(path.dirname(launcher), "agent-device-launcher.mjs"), "close"],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            timeout: "15 seconds",
            timeoutBehavior: "timedOutResult",
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.flatMap((result) => {
          const outcome = agentDeviceCloseOutcome(result);
          return outcome === "failed" || outcome === "timed-out"
            ? Effect.logWarning("Could not end the agent-device session", {
                launcher,
                outcome,
                stderr: result.stderr.slice(-500),
              })
            : Effect.void;
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not end the agent-device session", { launcher, cause }),
        ),
        Effect.ignore,
      ),
  };
  const probeContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.probe>>>();
  const localTargetContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof isLocalSshDeviceHost>>>();
  const service = yield* makeWithHosts(
    hosts,
    (host) =>
      Effect.gen(function* () {
        if (yield* isLocalSshDeviceHost(host).pipe(Effect.provide(localTargetContext))) {
          return yield* localHost.summary;
        }
        return yield* SshDeviceHost.probe(host).pipe(Effect.provide(probeContext));
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "DeviceHostError" &&
          (isSshCommandError(error.cause) ||
            SshDeviceHost.isSshConnectError(error.cause) ||
            SshDeviceHost.isSshWindowsHostError(error.cause))
            ? new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason: sshProbeFailureMessage(error),
                cause: error,
              })
            : new DeviceOperationError({
                operation: "probe host",
                reason: "request_failed",
                cause: error,
              }),
        ),
      ),
    configureAgent,
    (tool) =>
      (tool === "hub" ? ensureDeviceHub(config.baseDir) : ensureAgentDevice(config.baseDir)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "update device tool",
              reason:
                cause.reason === "npm_not_found" ? "package_manager_missing" : "command_failed",
              // npm's stderr can carry registry credentials; expose only the reason and exit code.
              ...(cause.exitCode !== undefined ? { exitCode: cause.exitCode } : {}),
              cause,
            }),
        ),
      ),
    launchers,
  );
  const hostContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.make>>>();
  const easContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof EasDeviceHost.make>>>();
  const simlockContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SimlockDeviceHost.make>>>();
  const simlockAgentCli = Effect.fn("DeviceService.simlockAgentCli")(
    function* (hostId: string) {
      const nodePath = yield* resolveNodeExecutable("Device automation");
      const tool = yield* ensureAgentDevice(config.baseDir).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceHost.DeviceHostError({ hostId, step: "installing agent tools", cause }),
        ),
      );
      return { nodePath, entryPath: tool.entryPath };
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const configured = new Map<string, { config: DeviceHostConfig; scope: Scope.Closeable }>();
  const unchanged = (current: DeviceHostConfig, previous: DeviceHostConfig) =>
    current.kind === "ssh" && previous.kind === "ssh"
      ? current.label === previous.label &&
        current.target === previous.target &&
        current.port === previous.port &&
        current.identityFile === previous.identityFile
      : JSON.stringify(current) === JSON.stringify(previous);
  const reconcile = Effect.fn("DeviceService.reconcile")(function* (
    configuredHosts: ReadonlyArray<DeviceHostConfig>,
  ) {
    const next = yield* remoteSshDeviceHosts(configuredHosts).pipe(
      Effect.provide(localTargetContext),
    );
    const removed = yield* service.withLifecycleLock(
      Effect.gen(function* () {
        const removed: Array<{ id: string; scope: Scope.Closeable }> = [];
        for (const [id, previous] of configured) {
          if (next.some((host) => host.id === id && unchanged(host, previous.config))) continue;
          hosts.delete(id);
          configured.delete(id);
          removed.push({ id, scope: previous.scope });
        }
        if (removed.length > 0) yield* service.refreshHosts;
        return removed;
      }),
    );
    // Stop old writers before deleting config files or publishing replacements, without blocking healthy hosts.
    yield* Effect.forEach(
      removed,
      ({ id, scope }) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          yield* fs.remove(yield* configPath(id), { force: true }).pipe(Effect.ignore);
        }),
      { concurrency: 4, discard: true },
    );
    yield* service.withLifecycleLock(
      Effect.gen(function* () {
        let added = false;
        for (const host of next) {
          if (configured.has(host.id)) continue;
          added = true;
          const hostScope = yield* Scope.fork(scope);
          if (host.kind === "simlock") {
            // Closing this scope releases the host's leases back to the pool.
            const instance = yield* SimlockDeviceHost.make(
              host,
              simlockAgentCli(host.id),
              settings.getSettings.pipe(
                Effect.map((current) =>
                  current.simlockDeviceHosts.find((saved) => saved.id === host.id),
                ),
              ),
              service.retryHost(host.id).pipe(Effect.ignore),
            ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(simlockContext));
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
            // Ask the gateway now, so a refused token shows in Settings before anyone opens a device.
            if ((yield* settings.getSettings).enableDeviceSupport)
              yield* instance
                .platformAvailability("ios")
                .pipe(
                  Effect.andThen(service.withLifecycleLock(service.refreshHosts)),
                  Effect.forkIn(hostScope),
                );
            continue;
          }
          if (host.kind === "eas") {
            // Closing this scope stops the host's running sessions, so a changed
            // limit or token never leaves a billed session behind.
            const instance = yield* EasDeviceHost.make(host).pipe(
              Effect.provideService(Scope.Scope, hostScope),
              Effect.provide(easContext),
            );
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
            continue;
          }
          const instance = yield* SshDeviceHost.make(
            host,
            (ready) =>
              (ready.agentDevice
                ? configureAgent(host.id, ready.agentDevice).pipe(Effect.asVoid)
                : Effect.void
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new DeviceHost.DeviceHostError({
                      hostId: host.id,
                      step: "configuring agent access",
                      cause: error,
                    }),
                ),
              ),
            (status, detail) =>
              service
                .setHostStatus(host.id, { status, ...(detail ? { detail } : {}) })
                .pipe(Effect.asVoid),
          ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(hostContext));
          hosts.set(host.id, instance);
          configured.set(host.id, { config: host, scope: hostScope });
        }
        // Refresh again after removed scopes closed so a late status write from an old host cannot linger.
        if (added || removed.length > 0) yield* service.refreshHosts;
      }),
    );
  });
  const changes = yield* settings.subscribeChanges;
  // Each kind has its own settings list; an id two lists share stays the first one's.
  const configuredHosts = (value: {
    readonly deviceHosts: ReadonlyArray<SshDeviceHostConfig>;
    readonly easDeviceHosts: ReadonlyArray<EasDeviceHostConfig>;
    readonly simlockDeviceHosts: ReadonlyArray<SimlockDeviceHostConfig>;
    readonly simlockDeviceHostsEnabled: boolean;
  }): ReadonlyArray<DeviceHostConfig> => {
    const hosts: Array<DeviceHostConfig> = [...value.deviceHosts];
    for (const host of [
      ...value.easDeviceHosts,
      ...(value.simlockDeviceHostsEnabled ? value.simlockDeviceHosts : []),
    ]) {
      if (!hosts.some((existing) => existing.id === host.id)) hosts.push(host);
    }
    return hosts;
  };
  yield* reconcile(configuredHosts(yield* settings.getSettings));
  yield* changes.pipe(
    Stream.runForEach((value) => reconcile(configuredHosts(value))),
    Effect.forkIn(scope),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(configured.values(), (value) => Scope.close(value.scope, Exit.void), {
      discard: true,
      concurrency: 4,
    }),
  );
  const easAccount: DeviceService["Service"]["easAccount"] = Effect.fn("DeviceService.easAccount")(
    function* (input) {
      const saved =
        input.hostId === undefined
          ? ""
          : ((yield* settings.getSettings).easDeviceHosts.find((host) => host.id === input.hostId)
              ?.accessToken ?? "");
      const credential = yield* EasDeviceHost.resolveSavedExpoCredential(
        secrets,
        input.accessToken ?? saved,
      );
      const viewer = yield* makeExpoApi(yield* HttpClient.HttpClient, credential).viewer;
      return { signedInAs: viewer.name, credentialSource: credential.source, apps: viewer.apps };
    },
    Effect.provide(easContext),
    // Only bounded text reaches the browser: the credential errors' own
    // guidance, or a category for what Expo answered, never Expo's text.
    Effect.mapError(
      (cause) =>
        new DeviceEasAccountError({
          reason:
            cause._tag === "ExpoApiError"
              ? cause.status === 401 || cause.status === 403
                ? `Expo rejected the credential (HTTP ${cause.status}).`
                : cause.rejected
                  ? "Expo refused the account check."
                  : "Could not complete the Expo account check."
              : cause.message,
        }),
    ),
  );

  const simlockIdentity: DeviceService["Service"]["simlockIdentity"] = Effect.fn(
    "DeviceService.simlockIdentity",
  )(
    function* (input) {
      const environment = yield* HostProcess.Environment;
      const gatewayUrl = (
        input.gatewayUrl || SimlockDeviceHost.machineSimlockToken(environment)?.gatewayUrl
      )?.replace(/\/$/, "");
      if (!gatewayUrl)
        return yield* new DeviceSimlockIdentityError({
          reason: "This machine's agent-device does not point at a Simlock gateway.",
        });
      const savedHost =
        input.hostId === undefined
          ? undefined
          : (yield* settings.getSettings).simlockDeviceHosts.find(
              (host) => host.id === input.hostId,
            );
      const token = input.agentToken
        ? {
            agentToken: yield* requireSettingsSecret(secrets, input.agentToken),
            source: "entered" as const,
          }
        : yield* SimlockDeviceHost.resolveSimlockToken(secrets, gatewayUrl, savedHost, environment);
      if (!token)
        return yield* new DeviceSimlockIdentityError({
          reason: savedHost?.agentToken
            ? "The saved token is for another gateway. Enter one for this gateway."
            : "No agent token for this gateway on this machine.",
        });
      const identity = yield* SimlockDeviceHost.simlockIdentity(gatewayUrl, token.agentToken).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceSimlockIdentityError({
              reason: SimlockDeviceHost.describeGatewayFailure(
                cause,
                gatewayUrl,
                token.source === "env" ? "this machine" : "this environment",
              ),
            }),
        ),
      );
      if (identity.role !== "agent")
        return yield* new DeviceSimlockIdentityError({
          reason: `That is a ${identity.role} token. Create one with --role agent.`,
        });
      return { gatewayUrl, signedInAs: identity.name, tokenSource: token.source };
    },
    Effect.catchTags({
      ServerSettingsError: () =>
        Effect.fail(new DeviceSimlockIdentityError({ reason: "Could not read the saved token." })),
      SettingsSecretUnresolvedError: (error) =>
        Effect.fail(new DeviceSimlockIdentityError({ reason: error.message })),
    }),
    Effect.provide(simlockContext),
  );

  return {
    ...service,
    easAccount,
    simlockIdentity,
  };
});

export const layer = Layer.effect(DeviceService, make).pipe(
  Layer.provide(LocalDeviceHost.layer),
  Layer.provide(SecretResolverLayer.layer),
);

export const stateStream = (service: DeviceService["Service"]): Stream.Stream<DeviceServiceState> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading so no change is lost.
      const subscription = yield* service.subscribe;
      const initial = yield* service.state;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.scoped);
