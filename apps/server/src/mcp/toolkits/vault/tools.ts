import {
  OrchestratorMcpFailure,
  VaultExecuteHttpInput,
  VaultExecuteHttpResult,
  VaultExecuteSudoInput,
  VaultExecuteSudoResult,
  VaultMcpStatusResult,
  VaultOperationError,
  VaultRunCliInput,
  VaultRunCommandResult,
  VaultRunWithSecretsInput,
} from "@harpia/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
];

const VaultToolFailure = Schema.Union([VaultOperationError, OrchestratorMcpFailure]);

const VaultStatusTool = Tool.make("harpia_vault_status", {
  description:
    "List scoped vault env secret names, API keys, CLI profiles, Secret Shield mode, and Managed Sudo state for this thread. Never returns secret values.",
  success: VaultMcpStatusResult,
  failure: VaultToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Inspect Harpia Vault status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const VaultRunCliTool = Tool.make("harpia_vault_run_cli", {
  description:
    "Run a configured CLI Vault profile with sealed credentials injected only into the child process and output scrubbed.",
  parameters: VaultRunCliInput,
  success: VaultRunCommandResult,
  failure: VaultToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Run CLI Vault profile")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const VaultHttpTool = Tool.make("harpia_vault_http", {
  description:
    "Send an HTTP request through the Harpia API Keys Gateway. The server injects auth for allowed hosts without exposing keys and scrubs the response.",
  parameters: VaultExecuteHttpInput,
  success: VaultExecuteHttpResult,
  failure: VaultToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Call API Keys Gateway")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const VaultRunWithSecretsTool = Tool.make("harpia_vault_run_with_secrets", {
  description:
    "Run a command with this thread's scoped vault env vars injected only into the child process and stdout/stderr scrubbed.",
  parameters: VaultRunWithSecretsInput,
  success: VaultRunCommandResult,
  failure: VaultToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Run command with vault secrets")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const VaultSudoTool = Tool.make("harpia_vault_sudo", {
  description:
    "Run a non-destructive command through Managed Sudo when enabled and unlocked in Settings -> Secrets.",
  parameters: VaultExecuteSudoInput,
  success: VaultExecuteSudoResult,
  failure: VaultToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Run command with Managed Sudo")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const VaultToolkit = Toolkit.make(
  VaultStatusTool,
  VaultRunCliTool,
  VaultHttpTool,
  VaultRunWithSecretsTool,
  VaultSudoTool,
);
