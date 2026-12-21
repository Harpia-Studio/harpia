import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSettingsWriteScope,
  type ManagedPolicyDocument,
  PolicyActionKind,
  PolicyActor,
  PolicyApprovalId,
  type PolicyGuardHookEntry,
  type PolicyGuardHookKind,
  type PolicyGuardHookStatus,
} from "@harpia/contracts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as HooksWorkflowsService from "../hooks/HooksWorkflowsService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { listManageableSettings } from "../policy/managedSettings.ts";
import { macosProfile, windowsAdml, windowsAdmx } from "../policy/policyTemplates.ts";
import * as ProjectPolicyService from "../policy/ProjectPolicyService.ts";
import { expandHomePath } from "../os-jank.ts";
import {
  isProcessAlive,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

const describePolicy = (
  policy: ManagedPolicy.ManagedPolicy["Service"],
  loaded: Effect.Success<ReturnType<typeof ManagedPolicy.loadedPolicy>>,
) => {
  const { document } = policy;
  if (document === undefined || loaded === null) {
    return "No managed policy on this machine. Every setting belongs to the user.\n";
  }
  const settings = Object.entries(document.settings ?? {});
  const lines = [
    `Managed by ${document.organization} (${policy.path}, fingerprint ${loaded.fingerprint}).`,
    ...(document.supportUrl === undefined ? [] : [`Support: ${document.supportUrl}`]),
    "",
    settings.length === 0 ? "No managed settings." : "Settings:",
    ...settings.map(
      ([path, setting]) =>
        `  ${path} = ${JSON.stringify(setting.value)} (${setting.locked ? "locked" : "default"})`,
    ),
  ];
  if (document.limits !== undefined) {
    lines.push("", "Limits:", JSON.stringify(document.limits, null, 2));
  }
  return `${lines.join("\n")}\n`;
};

/** Whether the server running from this Harpia home loaded the installed policy, which waits for a restart. */
export const describeRunningServer = Effect.fn("cli.policy.describeRunningServer")(function* (
  statePath: string,
  installed: Effect.Success<ReturnType<typeof ManagedPolicy.loadedPolicy>>,
) {
  const state = yield* readPersistedServerRuntimeState(statePath);
  if (Option.isNone(state) || !isProcessAlive(state.value.pid)) {
    return "No Harpia server is running from this Harpia home. The installed policy applies when one starts.";
  }
  const { pid, startedAt, managedPolicy: loaded } = state.value;
  const server = `The running server (pid ${pid}, started ${startedAt})`;
  if (loaded === undefined) {
    return `${server} does not report which policy it loaded. Restart it to apply the installed policy.`;
  }
  if ((loaded?.fingerprint ?? null) === (installed?.fingerprint ?? null)) {
    return loaded === null
      ? `${server} runs without a policy, as installed.`
      : `${server} loaded this policy.`;
  }
  const what =
    loaded === null
      ? "no policy"
      : `${loaded.organization}'s policy from ${loaded.source} (fingerprint ${loaded.fingerprint})`;
  return `${server} loaded ${what}. Restart Harpia to apply the installed policy.`;
});

const showCommand = Command.make("show", projectLocationFlags).pipe(
  Command.withDescription(
    "Show the policy installed on this machine, and whether the running server loaded it.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.show")(function* (flags) {
      // The command prints the policy itself; the server's startup log line would repeat it.
      const policy = yield* ManagedPolicy.ManagedPolicy.pipe(
        Effect.provide(
          ManagedPolicy.layer.pipe(
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
          ),
        ),
      );
      const installed = yield* ManagedPolicy.loadedPolicy(policy);
      yield* Console.log(describePolicy(policy, installed));
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
      yield* Console.log(yield* describeRunningServer(config.serverRuntimeStatePath, installed));
    }),
  ),
);

const checkCommand = Command.make("check", {
  file: Argument.String("file").pipe(Argument.withDescription("Policy file to validate.")),
}).pipe(
  Command.withDescription("Validate a policy file before deploying it."),
  Command.withHandler(
    Effect.fn("cli.policy.check")(function* ({ file }) {
      const policyFile = yield* expandHomePath(file);
      // Startup treats a missing file as no policy; a draft that is not there checks nothing.
      if (!(yield* (yield* FileSystem.FileSystem).exists(policyFile))) {
        return yield* new CliError.UserError({
          cause: file,
          userMessage: `No policy file at ${file}.`,
        });
      }
      const policy = yield* ManagedPolicy.load(policyFile);
      yield* Console.log(describePolicy(policy, yield* ManagedPolicy.loadedPolicy(policy)));
    }),
  ),
);

const SAMPLE_POLICY: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { maxRuntimeMode: "auto-accept-edits", clients: ["desktop"], telemetry: false },
};

const templatesCommand = Command.make("templates", {
  directory: Argument.String("directory").pipe(
    Argument.withDescription("Directory to write the templates to."),
  ),
  policy: Flag.String("policy").pipe(
    Flag.withDescription("Policy file to put in the macOS profile. Default: a small sample."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Write the Windows Group Policy template and a macOS configuration profile.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.templates")(function* ({ directory, policy }) {
      // path.join("", ...) writes into the current folder, which the user did not name.
      if (directory.trim().length === 0) {
        return yield* new CliError.UserError({
          cause: directory,
          userMessage: "The output directory cannot be empty.",
        });
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let document = SAMPLE_POLICY;
      if (Option.isSome(policy)) {
        const file = yield* expandHomePath(policy.value);
        if (!(yield* fs.exists(file))) {
          return yield* new CliError.UserError({
            cause: policy.value,
            userMessage: `No policy file at ${policy.value}.`,
          });
        }
        const loaded = (yield* ManagedPolicy.load(file)).document;
        if (loaded !== undefined) document = loaded;
      }
      const random = yield* SecureRandom.SecureRandom;
      const profile = macosProfile(document, {
        profile: yield* random.uuidV4().pipe(Effect.orDie),
        payload: yield* random.uuidV4().pipe(Effect.orDie),
      });
      if (profile._tag === "Invalid") {
        return yield* new CliError.UserError({ cause: document, userMessage: profile.reason });
      }
      const outputDir = yield* expandHomePath(directory);
      const files = [
        [path.join(outputDir, "windows", "harpia.admx"), windowsAdmx()],
        [path.join(outputDir, "windows", "en-US", "harpia.adml"), windowsAdml()],
        [path.join(outputDir, "macos", "harpia.mobileconfig"), profile.profile],
      ] as const;
      for (const [file, contents] of files) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, contents);
        yield* Console.log(file);
      }
    }),
  ),
);

const describeManageableSettings = () =>
  listManageableSettings()
    .map(
      ([path, value]) =>
        `${path} = ${value === undefined ? "(no default)" : JSON.stringify(value)}`,
    )
    .join("\n");

const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("List the settings a policy can manage, with their defaults."),
  Command.withHandler(() => Console.log(describeManageableSettings())),
);

const runWithProjectPolicy = <A, E>(
  flags: {
    readonly baseDir: Option.Option<string>;
  },
  effect: Effect.Effect<A, E, ProjectPolicyService.ProjectPolicyService>,
) =>
  Effect.flatMap(GlobalFlag.LogLevel, (logLevel) =>
    Effect.flatMap(resolveCliAuthConfig(flags, logLevel), (config) => {
      const policyLayer = ProjectPolicyService.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
        Layer.provide(NodeServices.layer),
      );
      return effect.pipe(Effect.provide(policyLayer));
    }),
  );

const rulesCommand = Command.make("rules", projectLocationFlags).pipe(
  Command.withDescription("List configured project/global policy rules and Peer Guard status."),
  Command.withHandler(
    Effect.fn("cli.policy.rules")(function* (flags) {
      const snapshot = yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.getSnapshot(),
        ),
      );
      const lines = [
        `Peer Guard: ${snapshot.peerGuard.enabled ? "enabled" : "disabled"} (privilegeEscalation=${snapshot.peerGuard.blockPrivilegeEscalation}, destructiveGit=${snapshot.peerGuard.blockDestructiveGitDelegation}, remotePeerApproval=${snapshot.peerGuard.requireApprovalForRemotePeer})`,
        `Protected setting prefixes: ${snapshot.peerGuard.protectedSettingPrefixes.join(", ")}`,
        "",
        snapshot.rules.length === 0
          ? "No custom policy rules configured."
          : `Rules (${snapshot.rules.length}):`,
        ...snapshot.rules.map(
          (rule) =>
            `  [${rule.enabled ? "ON" : "OFF"}] (${rule.decision.toUpperCase()}) p=${rule.priority} ${rule.scope}${rule.scopeKey ? `:${rule.scopeKey}` : ""} ${rule.actionKind} "${rule.pattern}" - ${rule.name} (${rule.id})`,
        ),
      ];
      yield* Console.log(lines.join("\n"));
    }),
  ),
);

const evalCommand = Command.make("eval", {
  ...projectLocationFlags,
  kind: Flag.Literals("kind", PolicyActionKind.literals).pipe(
    Flag.withDescription("Action kind to evaluate."),
  ),
  target: Flag.String("target").pipe(Flag.withDescription("Target path, command, or setting key.")),
  project: Flag.String("project").pipe(Flag.withDescription("Optional project ID."), Flag.optional),
  actor: Flag.Literals("actor", PolicyActor.literals).pipe(
    Flag.withDescription("Actor requesting the action."),
    Flag.withDefault("cli" as const),
  ),
  queue: Flag.Boolean("queue").pipe(
    Flag.withDescription("Queue a pending approval request when decision is ask."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Evaluate an action against project policy rules and Peer Guard."),
  Command.withHandler(
    Effect.fn("cli.policy.eval")(function* (flags) {
      const result = yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.evaluateAction({
            actionKind: flags.kind,
            target: flags.target,
            ...(Option.isSome(flags.project) ? { projectId: flags.project.value } : {}),
            actor: flags.actor,
            queueApprovalOnAsk: flags.queue,
          }),
        ),
      );
      yield* Console.log(
        [
          `Decision: ${result.decision.toUpperCase()}`,
          `Rule: ${result.matchedRuleName ?? "(default)"}`,
          `Reason: ${result.reason}`,
          ...(result.approvalId === null ? [] : [`Approval ID: ${result.approvalId}`]),
        ].join("\n"),
      );
    }),
  ),
);

const approvalsCommand = Command.make("approvals", projectLocationFlags).pipe(
  Command.withDescription("List pending policy approval requests."),
  Command.withHandler(
    Effect.fn("cli.policy.approvals")(function* (flags) {
      const snapshot = yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.getSnapshot(),
        ),
      );
      if (snapshot.pendingApprovals.length === 0) {
        yield* Console.log("No pending policy approval requests.");
        return;
      }
      yield* Console.log(
        snapshot.pendingApprovals
          .map(
            (item) =>
              `${item.id} [${item.actionKind}] actor=${item.actor} target="${item.target}" expires=${item.expiresAt}`,
          )
          .join("\n"),
      );
    }),
  ),
);

const approveCommand = Command.make("approve", {
  ...projectLocationFlags,
  id: Argument.String("id").pipe(Argument.withDescription("Pending approval request ID.")),
}).pipe(
  Command.withDescription("Approve a pending policy approval request."),
  Command.withHandler(
    Effect.fn("cli.policy.approve")(function* (flags) {
      yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.decideApproval({
            id: PolicyApprovalId.make(flags.id),
            decision: "approved",
          }),
        ),
      );
      yield* Console.log(`Approved ${flags.id}.`);
    }),
  ),
);

const denyCommand = Command.make("deny", {
  ...projectLocationFlags,
  id: Argument.String("id").pipe(Argument.withDescription("Pending approval request ID.")),
}).pipe(
  Command.withDescription("Deny a pending policy approval request."),
  Command.withHandler(
    Effect.fn("cli.policy.deny")(function* (flags) {
      yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.decideApproval({
            id: PolicyApprovalId.make(flags.id),
            decision: "denied",
          }),
        ),
      );
      yield* Console.log(`Denied ${flags.id}.`);
    }),
  ),
);

const formatGuardHookEntries = (
  hooks: Readonly<Record<PolicyGuardHookKind, PolicyGuardHookEntry>> | undefined,
  indent: string,
): ReadonlyArray<string> => {
  const hookOrder: readonly PolicyGuardHookKind[] = ["pre-push", "pre-commit", "post-merge"];
  const lines: string[] = [];
  for (const kind of hookOrder) {
    const entry = hooks?.[kind];
    if (!entry) continue;
    const state = entry.managedByHarpia
      ? entry.upToDate
        ? "active"
        : "update available"
      : entry.installed
        ? "custom hook present"
        : "not installed";
    lines.push(`${indent}${kind}: ${state}${entry.hookPath ? ` (${entry.hookPath})` : ""}`);
  }
  return lines;
};

const formatGuardHookStatus = (status: PolicyGuardHookStatus): string => {
  if (!status.isGitRepo) {
    return `${status.repoPath}: not a Git repository.`;
  }
  if (status.isMultiRoot && status.repositories && status.repositories.length > 0) {
    const activeCount = status.repositories.filter(
      (repo) => repo.managedByHarpia && repo.upToDate,
    ).length;
    const lines = [
      `Multi-root workspace: ${status.repoPath} (${activeCount}/${status.repositories.length} active)`,
    ];
    for (const repo of status.repositories) {
      const repoState =
        repo.managedByHarpia && repo.upToDate
          ? "active"
          : repo.managedByHarpia
            ? "update available"
            : repo.installed
              ? "custom hook present"
              : "not installed";
      lines.push(`  ${repo.name} (${repo.repoPath}): ${repoState}`);
      lines.push(...formatGuardHookEntries(repo.hooks, "    "));
    }
    return lines.join("\n");
  }
  return [`Repository: ${status.repoPath}`, ...formatGuardHookEntries(status.hooks, "  ")].join(
    "\n",
  );
};

const hookStatusCommand = Command.make("hook-status", {
  ...projectLocationFlags,
  repoPath: Argument.String("repoPath").pipe(
    Argument.withDescription("Git repository path."),
    Argument.withDefault("."),
  ),
}).pipe(
  Command.withDescription(
    "Check Harpia pre-push, pre-commit, and post-merge policy guard hooks in a Git repository.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.hookStatus")(function* (flags) {
      const targetPath = yield* expandHomePath(flags.repoPath);
      const status = yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.checkGuardHook({ repoPath: targetPath }),
        ),
      );
      yield* Console.log(formatGuardHookStatus(status));
    }),
  ),
);

const hookInstallCommand = Command.make("hook-install", {
  ...projectLocationFlags,
  repoPath: Argument.String("repoPath").pipe(
    Argument.withDescription("Git repository path."),
    Argument.withDefault("."),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription("Overwrite existing non-POSIX or binary hooks instead of failing."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Install Harpia pre-push, pre-commit, and post-merge policy guard hooks in a Git repository.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.hookInstall")(function* (flags) {
      const targetPath = yield* expandHomePath(flags.repoPath);
      const status = yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.installGuardHook({ repoPath: targetPath, force: flags.force }),
        ),
      );
      yield* Console.log(`Installed Harpia policy guard hooks:\n${formatGuardHookStatus(status)}`);
    }),
  ),
);

const hookUninstallCommand = Command.make("hook-uninstall", {
  ...projectLocationFlags,
  repoPath: Argument.String("repoPath").pipe(
    Argument.withDescription("Git repository path (defaults to current working directory)."),
    Argument.withDefault("."),
  ),
}).pipe(
  Command.withDescription(
    "Remove Harpia-managed pre-push, pre-commit, and post-merge policy guard hooks while preserving custom hooks.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.hookUninstall")(function* (flags) {
      const targetPath = yield* expandHomePath(flags.repoPath);
      const status = yield* runWithProjectPolicy(
        flags,
        Effect.flatMap(ProjectPolicyService.ProjectPolicyService, (service) =>
          service.uninstallGuardHook({ repoPath: targetPath }),
        ),
      );
      yield* Console.log(`Removed Harpia policy guard hooks:\n${formatGuardHookStatus(status)}`);
    }),
  ),
);

const CLEANUP_SWEEP_TIMEOUT = Duration.seconds(10);

export const triggerLiveCleanupSweep = Effect.fn("cli.policy.triggerLiveCleanupSweep")(function* (
  config: ServerConfig.ServerConfig["Service"],
) {
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return false;
  }
  const authLayer = Layer.mergeAll(EnvironmentAuth.layerRuntime, FetchHttpClient.layer).pipe(
    Layer.provide(ServerConfig.layer(config)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
  );
  return yield* RunningServer.serverClient(runtimeState.value.origin, [
    AuthSettingsWriteScope,
  ]).pipe(
    Effect.flatMap((client) => client.storageCleanup.sweep({ headers: {} })),
    Effect.as(true),
    Effect.timeout(CLEANUP_SWEEP_TIMEOUT),
    Effect.scoped,
    Effect.provide(authLayer),
    Effect.orElseSucceed(() => false),
  );
});

const cleanupSweepCommand = Command.make("cleanup-sweep", projectLocationFlags).pipe(
  Command.withDescription(
    "Trigger a non-blocking storage cleanup sweep on the running Harpia server (exits 0 when stopped).",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.cleanupSweep")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        prepareDirectories: false,
      }).pipe(Effect.orElseSucceed(() => null));
      if (config === null) {
        return;
      }
      yield* triggerLiveCleanupSweep(config).pipe(Effect.ignore);
    }),
  ),
);

const formatBuiltinGuardrailsStatus = (
  status: Effect.Success<
    ReturnType<HooksWorkflowsService.HooksWorkflowsService["Service"]["getSnapshot"]>
  >["builtinGuardrails"],
): string => {
  const fmtHarness = (
    name: string,
    state: { readonly installed: boolean; readonly upToDate: boolean },
  ) =>
    `${name}: ${state.installed ? (state.upToDate ? "active" : "update available") : "not installed"}`;
  const fmtGuard = (name: string, enabled: boolean) => `  ${name}: ${enabled ? "on" : "off"}`;
  return [
    `Runner: ${status.runnerInstalled ? (status.runnerUpToDate ? "up to date" : "update available") : "not installed"} (${status.runnerPath})`,
    `Env inspector: ${status.envKeysPath}`,
    `Harnesses: ${fmtHarness("antigravity", status.antigravity)}, ${fmtHarness("claude", status.claude)}`,
    "Guards:",
    fmtGuard("secretShield", status.guards.secretShield),
    fmtGuard("mainCheckout", status.guards.mainCheckout),
    fmtGuard("testTamper", status.guards.testTamper),
    fmtGuard("stopGate", status.guards.stopGate),
  ].join("\n");
};

const runWithHooksWorkflows = <A, E>(
  effect: Effect.Effect<A, E, HooksWorkflowsService.HooksWorkflowsService>,
) =>
  effect.pipe(
    Effect.provide(
      HooksWorkflowsService.layer.pipe(
        Layer.provide(NodeCrypto.layer),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const guardrailsStatusCommand = Command.make("status").pipe(
  Command.withDescription(
    "Show Harpia built-in AI guardrail hooks status across Claude Code and Antigravity.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.guardrailsStatus")(function* () {
      const snap = yield* runWithHooksWorkflows(
        Effect.flatMap(HooksWorkflowsService.HooksWorkflowsService, (service) =>
          service.getSnapshot(),
        ),
      );
      yield* Console.log(formatBuiltinGuardrailsStatus(snap.builtinGuardrails));
    }),
  ),
);

const guardrailsInstallCommand = Command.make("install").pipe(
  Command.withDescription(
    "Install or update Harpia's built-in AI guardrail hooks (Secret Shield, Primary Checkout, Test Tamper, Stop Gate) for Claude Code and Antigravity.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.guardrailsInstall")(function* () {
      const snap = yield* runWithHooksWorkflows(
        Effect.flatMap(HooksWorkflowsService.HooksWorkflowsService, (service) =>
          service.syncBuiltinGuards({ action: "install" }),
        ),
      );
      yield* Console.log(
        `Installed Harpia built-in guardrails:\n${formatBuiltinGuardrailsStatus(snap.builtinGuardrails)}`,
      );
    }),
  ),
);

const guardrailsUninstallCommand = Command.make("uninstall").pipe(
  Command.withDescription(
    "Uninstall Harpia's built-in AI guardrail hooks from Claude Code and Antigravity while preserving custom hooks.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.guardrailsUninstall")(function* () {
      const snap = yield* runWithHooksWorkflows(
        Effect.flatMap(HooksWorkflowsService.HooksWorkflowsService, (service) =>
          service.syncBuiltinGuards({ action: "uninstall" }),
        ),
      );
      yield* Console.log(
        `Uninstalled Harpia built-in guardrails:\n${formatBuiltinGuardrailsStatus(snap.builtinGuardrails)}`,
      );
    }),
  ),
);

const guardrailsCommand = Command.make("guardrails").pipe(
  Command.withDescription("Manage Harpia built-in AI guardrail hooks across harnesses."),
  Command.withSubcommands([
    guardrailsStatusCommand,
    guardrailsInstallCommand,
    guardrailsUninstallCommand,
  ]),
);

export const policyCommand = Command.make("policy").pipe(
  Command.withDescription("Inspect managed policies and project guardrails."),
  Command.withSubcommands([
    showCommand,
    checkCommand,
    settingsCommand,
    templatesCommand,
    rulesCommand,
    evalCommand,
    approvalsCommand,
    approveCommand,
    denyCommand,
    hookStatusCommand,
    hookInstallCommand,
    hookUninstallCommand,
    guardrailsCommand,
    cleanupSweepCommand,
  ]),
);
