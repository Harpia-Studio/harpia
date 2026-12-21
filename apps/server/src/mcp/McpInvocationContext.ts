import {
  type AgentFeedbackMode,
  type AuthMcpClientAccess,
  type EnvironmentId,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  PreviewAutomationUnavailableError,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type RuntimeMode,
  type ThreadId,
} from "@harpia/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { McpToolExposureMode } from "@harpia/provider-core/server/mcpSession";
import { formatThreadLink, hostedThreadLink } from "@harpia/shared/threadLinks";

const ALL_MCP_CAPABILITIES = [
  "preview",
  "orchestration",
  "worktree",
  "device",
  "pull-requests",
  "issues",
  "background-wait",
  "codegraph",
] as const;
export type McpCapability = (typeof ALL_MCP_CAPABILITIES)[number];

export interface McpThreadCaller {
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  /** A delegated child task; its parent owns the work it hands back. */
  readonly subagent?: boolean;
}

export interface McpClientCaller {
  readonly sessionId: string;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  /**
   * Another Harpia environment's peer link. What it starts here carries its
   * session as `linkOrigin`, and it changes only that work (`linkOrigin.ts`).
   */
  readonly linked?: boolean | undefined;
  /** When a peer link's session ends unless it is used again, answered as `Harpia-Link-Expires-At`. */
  readonly linkExpiresAt?: DateTime.Utc | undefined;
  /**
   * Narrower modes the client asked for on this request (`Harpia-Mode-Limit`):
   * another environment passing on the limits of the agent it calls for.
   */
  readonly narrowedTo?: ClientModes | undefined;
  /** A linked environment's thread this request is made for (`Harpia-Sender-Thread`). */
  readonly senderThread?: OrchestrationV2LinkedSender | undefined;
  /** An outside client's thread links go through this hosted app, as Copy thread's do. */
  readonly hostedAppUrl?: string | undefined;
}

/**
 * `Harpia-Mode-Limit: <runtimeMode>/<interactionMode>` lets an OAuth client cap
 * a request below what it was approved with: another environment passes on
 * the limits of the agent it calls for. It can only narrow (see
 * `clientModeCeiling`), so a client gains nothing by sending a broad one.
 */
export const MODE_LIMIT_HEADER = "harpia-mode-limit";

/**
 * `Harpia-Link-Expires-At: <ISO time>` answers a peer link's request with when its
 * session now ends. Using a link renews it, so the linking side keeps this.
 */
export const LINK_EXPIRES_AT_HEADER = "harpia-link-expires-at";

/**
 * `Harpia-Sender-Thread: <environmentId>/<threadId>/<title>`, each URI-encoded: the
 * thread another environment makes a request for, so what it sends here can name
 * it. Read only from a linked client.
 */
export const SENDER_THREAD_HEADER = "harpia-sender-thread";

/**
 * `Harpia-Link-Label: <URI-encoded name>`: a linked environment's current name. The
 * session keeps the name it had when it paired, so a rename reaches here this way.
 * Read only from a linked client.
 */
export const LINK_LABEL_HEADER = "harpia-link-label";

export interface ClientModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const runtimeModeRank: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};
const interactionModeRank: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

/**
 * The modes a client caller's writes are capped at: what it was approved
 * with, narrowed by what it asked for on this request. A read-only client
 * never reaches a write (`McpToolAccess` refuses it first), so it maps to the
 * lowest runtime mode rather than to nothing.
 */
export const clientModeCeiling = (client: McpClientCaller | undefined): ClientModes => {
  const approved: ClientModes = {
    runtimeMode:
      client === undefined || client.access === "read-only" ? "approval-required" : client.access,
    interactionMode: "default",
  };
  const asked = client?.narrowedTo;
  if (asked === undefined) return approved;
  return {
    runtimeMode:
      runtimeModeRank[asked.runtimeMode] < runtimeModeRank[approved.runtimeMode]
        ? asked.runtimeMode
        : approved.runtimeMode,
    interactionMode:
      interactionModeRank[asked.interactionMode] < interactionModeRank[approved.interactionMode]
        ? asked.interactionMode
        : approved.interactionMode,
  };
};

/**
 * A client approved above an administrator's runtime-mode ceiling acts as if it had narrowed
 * itself to the ceiling, so what it starts and schedules is not refused for a mode it never chose.
 */
export const withRuntimeModeCeiling = (
  scope: McpInvocationScope,
  ceiling: RuntimeMode | undefined,
): McpInvocationScope => {
  if (ceiling === undefined) return scope;
  if (scope.client === undefined) return { ...scope, runtimeModeCeiling: ceiling };
  const asked = scope.client.narrowedTo;
  return {
    ...scope,
    runtimeModeCeiling: ceiling,
    client: {
      ...scope.client,
      narrowedTo: {
        runtimeMode:
          asked !== undefined && runtimeModeRank[asked.runtimeMode] < runtimeModeRank[ceiling]
            ? asked.runtimeMode
            : ceiling,
        interactionMode: asked?.interactionMode ?? "default",
      },
    },
  };
};

export type McpTokenKind = "native" | "agent-cli";

export const AGENT_CLI_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "harpia_thread_list",
  "harpia_thread_read",
  "harpia_thread_search",
  "harpia_thread_send",
  "harpia_thread_wait",
  "harpia_thread_launch",
  "harpia_thread_update",
  "harpia_thread_configure",
  "harpia_thread_interrupt",
  "harpia_thread_organize",
  "harpia_queue",
  "harpia_pending_request",
  "create_threads",
  "tool_search",
  "tool_call",
  "harpia_vault_status",
  "harpia_vault_run_cli",
]);

export const isAgentCliAllowedTool = (toolName: string): boolean =>
  AGENT_CLI_ALLOWED_TOOLS.has(toolName);

/** Thread callers default to their own thread; client callers need thread for tools that act as the caller. */
export interface McpInvocationScope {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly issuedAt: number;
  readonly requestNamespace: string;
  readonly thread: McpThreadCaller | undefined;
  readonly client: McpClientCaller | undefined;
  readonly tokenKind?: McpTokenKind | undefined;
  /** False while a managed policy turns links off here. */
  readonly linkedEnvironments?: boolean;
  /** The Agent feedback mode here; `/mcp` reads it per request. Unset is off. */
  readonly agentFeedback?: AgentFeedbackMode;
  /** The broadest runtime mode an administrator lets a thread run in here. Unset is full access. */
  readonly runtimeModeCeiling?: RuntimeMode | undefined;
  /** True while Labs → Workflows is on here; `/mcp` reads it per request. Unset is off. */
  readonly workflows?: boolean;
  /** True while Labs → Thread groups is on here; `/mcp` reads it per request. Unset is off. */
  readonly threadGroups?: boolean;
  /**
   * The origin this `/mcp` request reached, e.g. a Harpia Connect tunnel. Hosted clients cannot
   * see the URL they were configured with, so links they must fetch carry it. Unset in-process.
   */
  readonly origin?: string | undefined;
  /** False when the calling thread's project is on no forge Harpia reads; `/mcp` reads it per request. */
  readonly forge?: boolean;
  /** False when Linear has no API key saved on this server; `/mcp` reads it per request. */
  readonly linearConnected?: boolean;
  /** False when Harpia Collab has no connection saved on this server; `/mcp` reads it per request. */
  readonly collabConnected?: boolean;
  /** False when Built-in Email has no connected account saved on this server; `/mcp` reads it per request. */
  readonly emailConnected?: boolean;
  /** False when Built-in Email is in draft_only mode; `/mcp` reads it per request. */
  readonly emailSendAllowed?: boolean;
  /** False when CodeGraph is disabled on this server; `/mcp` reads it per request. */
  readonly codeGraphEnabled?: boolean;
  /** Set from `harpia-tool-exposure` when an ACP client defers optional Harpia MCP tools. */
  readonly toolExposure?: McpToolExposureMode | undefined;
}

/**
 * Harpia renders `harpia-thread://` links as thread chips. Other MCP clients cannot open them, so
 * they get the hosted link Copy thread copies, which opens the thread in either app or a browser.
 * A known `title` labels the chip for clients that cannot load this environment's threads.
 */
export const threadLinkFor = (
  scope: Pick<McpInvocationScope, "environmentId" | "client">,
  threadId: ThreadId,
  title?: string,
): string => {
  const hostedAppUrl = scope.client?.hostedAppUrl;
  const ref = { environmentId: scope.environmentId, threadId };
  return hostedAppUrl === undefined
    ? formatThreadLink(ref, title)
    : hostedThreadLink(ref, hostedAppUrl);
};

export class McpInvocationContext extends Context.Service<
  McpInvocationContext,
  McpInvocationScope
>()("harpia/mcp/McpInvocationContext") {}

export const pendingUploadOwner = (scope: McpInvocationScope): string =>
  scope.thread?.threadId ?? scope.requestNamespace;

/**
 * `McpSchema.EnabledWhen` for tools a delegated child must not see or call.
 * EnabledWhen only receives the MCP client profile, so read the Harpia caller from the request fiber.
 */
export const hiddenFromSubagents = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread?.subagent !== true;
};

/**
 * `McpSchema.EnabledWhen` for tools that act as the calling thread: a client
 * from outside has none. Discovery only; `McpToolAccess` still refuses the
 * call, and `toLayer` requires this on every thread-bound declaration.
 */
export const hiddenFromOutsideClients = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope === undefined || scope.thread !== undefined;
};

/** `hiddenFromOutsideClients`, and hidden from a thread whose provider cannot hold for background work. */
export const hiddenWithoutBackgroundWait = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    scope === undefined || (scope.thread !== undefined && scope.capabilities.has("background-wait"))
  );
};

/** `McpSchema.EnabledWhen` for tools only a client outside a thread drives, such as the CLI. */
export const hiddenFromThreads = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread === undefined;
};

/**
 * `McpSchema.EnabledWhen` for tools one environment calls on another over a link, which no agent
 * and no other outside client is offered. Discovery only: the handler refuses the call too.
 */
export const linkedCallersOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.client?.linked === true;
};

/** `McpSchema.EnabledWhen` for tools that only serve links, hidden while a policy turns them off. */
export const hiddenWhileLinksOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.linkedEnvironments !== false;
};

/** `McpSchema.EnabledWhen` for thread group tools. Discovery only: the handler refuses the call too. */
export const hiddenWhileThreadGroupsOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.threadGroups === true;
};

/** `McpSchema.EnabledWhen` for agent feedback tools, for every client including `harpia feedback`. */
export const hiddenWhileFeedbackOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.agentFeedback !== undefined && scope.agentFeedback !== "off";
};

/** `McpSchema.EnabledWhen` for workflow event types: outside clients only, while Workflows is on. */
export const hiddenUnlessWorkflowEvents = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope !== undefined && scope.thread === undefined && scope.workflows === true;
};

/** `McpSchema.EnabledWhen` for tools that act on the thread's forge, hidden where it has none. */
export const hiddenWithoutForge = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.forge !== false;
};

const ISSUE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_issues",
  "read_issue",
  "create_issue",
  "update_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "link_issues",
  "unlink_issue",
  "list_thread_issues",
]);

/**
 * Discovery-only filter applied on `tools/list` and `tool_search` (never blocking direct `tools/call`),
 * so unconfigured integrations and disabled capabilities never bloat context while direct calls still
 * return actionable Settings recovery errors.
 */
export const isToolDiscoverableForScope = (
  toolName: string,
  scope: McpInvocationScope | undefined,
): boolean => {
  if (scope === undefined) return true;
  if (scope.tokenKind === "agent-cli") {
    return isAgentCliAllowedTool(toolName);
  }
  if (toolName.startsWith("linear_")) {
    return scope.linearConnected !== false && scope.capabilities.has("issues");
  }
  if (ISSUE_TOOL_NAMES.has(toolName)) {
    return scope.capabilities.has("issues");
  }
  if (toolName.startsWith("preview_") || toolName.startsWith("harpia_preview_")) {
    return scope.capabilities.has("preview");
  }
  if (toolName.startsWith("device_")) {
    return scope.capabilities.has("device");
  }
  if (toolName.startsWith("harpia_collab_")) {
    return scope.collabConnected !== false;
  }
  if (toolName.startsWith("email_")) {
    if (scope.emailConnected === false) return false;
    if (toolName === "email_send_message" && scope.emailSendAllowed === false) return false;
    return true;
  }
  if (toolName.startsWith("codegraph_")) {
    return scope.codeGraphEnabled !== false;
  }
  if (toolName.startsWith("harpia_worktree_")) {
    return scope.capabilities.has("worktree");
  }
  if (
    toolName.startsWith("pull_request") ||
    toolName.includes("_pull_request") ||
    toolName === "ci_logs" ||
    toolName === "ci_rerun"
  ) {
    return scope.capabilities.has("pull-requests");
  }
  return true;
};

export type McpCapabilityError<C extends McpCapability> = C extends "preview"
  ? PreviewAutomationUnavailableError
  : McpCapabilityUnavailableError;

const missingCapability = (
  invocation: McpInvocationScope,
  capability: McpCapability,
): PreviewAutomationUnavailableError | McpCapabilityUnavailableError => {
  const fields = {
    environmentId: invocation.environmentId,
    ...(invocation.thread === undefined
      ? {}
      : {
          threadId: invocation.thread.threadId,
          providerSessionId: invocation.thread.providerSessionId,
          providerInstanceId: invocation.thread.providerInstanceId,
        }),
  };
  return capability === "preview"
    ? new PreviewAutomationUnavailableError({ capability, ...fields })
    : new McpCapabilityUnavailableError({ capability, ...fields });
};

export const requireMcpCapability = <const C extends McpCapability>(
  capability: C,
): Effect.Effect<McpInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation) => invocation.capabilities.has(capability),
      (invocation) => missingCapability(invocation, capability) as McpCapabilityError<C>,
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

export const requireThreadMcpCapability = <const C extends "preview" | "device">(
  capability: C,
): Effect.Effect<McpThreadInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation): invocation is McpThreadInvocationScope =>
        invocation.capabilities.has(capability) && invocation.thread !== undefined,
      (invocation) => missingCapability(invocation, capability) as McpCapabilityError<C>,
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

const threadCallerRequired = (operation: string) =>
  new OrchestratorMcpFailure({
    code: "thread_credential_required",
    message: `${operation} acts as the calling Harpia thread, so it needs an agent running inside Harpia. This MCP client signed in from outside a thread.`,
  });

export type McpThreadInvocationScope = McpInvocationScope & { readonly thread: McpThreadCaller };

export const requireThreadScope = (scope: McpInvocationScope, operation: string) =>
  scope.thread === undefined
    ? Effect.fail(threadCallerRequired(operation))
    : Effect.succeed(scope as McpThreadInvocationScope);
