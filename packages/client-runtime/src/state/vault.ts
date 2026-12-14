import { WS_METHODS, type EnvironmentId } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createVaultEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:vault:snapshot",
    tag: WS_METHODS.vaultGetSnapshot,
    staleTimeMs: 5_000,
    idleTtlMs: 2 * 60_000,
  });

  const refreshSnapshot = (
    target: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId: target.environmentId, input: {} }));
    });

  return {
    snapshot,
    listAudit: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:list-audit",
      tag: WS_METHODS.vaultListAudit,
    }),
    upsertSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:upsert-secret",
      tag: WS_METHODS.vaultUpsertSecret,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    deleteSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:delete-secret",
      tag: WS_METHODS.vaultDeleteSecret,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    revealSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:reveal-secret",
      tag: WS_METHODS.vaultRevealSecret,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    importDotEnv: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:import-dotenv",
      tag: WS_METHODS.vaultImportDotEnv,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    upsertApiKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:upsert-api-key",
      tag: WS_METHODS.vaultUpsertApiKey,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    deleteApiKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:delete-api-key",
      tag: WS_METHODS.vaultDeleteApiKey,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    upsertCliProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:upsert-cli-profile",
      tag: WS_METHODS.vaultUpsertCliProfile,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    deleteCliProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:delete-cli-profile",
      tag: WS_METHODS.vaultDeleteCliProfile,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    updateShieldConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:update-shield",
      tag: WS_METHODS.vaultUpdateShieldConfig,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    checkShieldPath: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:check-shield",
      tag: WS_METHODS.vaultCheckShieldPath,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    updateSudoConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:update-sudo",
      tag: WS_METHODS.vaultUpdateSudoConfig,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    setSudoPassword: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:set-sudo-password",
      tag: WS_METHODS.vaultSetSudoPassword,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    createGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:create-grant",
      tag: WS_METHODS.vaultCreateGrant,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    revokeGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:revoke-grant",
      tag: WS_METHODS.vaultRevokeGrant,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    rotateKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:rotate-key",
      tag: WS_METHODS.vaultRotateKey,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    getSealedAudit: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:security:get-audit-log",
      tag: WS_METHODS.securityGetAuditLog,
    }),
    verifySealedAudit: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:security:verify-audit-log",
      tag: WS_METHODS.securityVerifyAuditLog,
    }),
    exportSealedAudit: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:security:export-audit-log",
      tag: WS_METHODS.securityExportAuditLog,
    }),
  };
}
