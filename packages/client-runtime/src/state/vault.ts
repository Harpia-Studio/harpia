import { WS_METHODS, type EnvironmentId, type VaultSsoChallenge } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const EMPTY_SSO_CHALLENGES: ReadonlyArray<VaultSsoChallenge> = Object.freeze([]);

export function createVaultEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:vault:snapshot",
    tag: WS_METHODS.vaultGetSnapshot,
    staleTimeMs: 5_000,
    idleTtlMs: 2 * 60_000,
  });

  const ssoChallengesSubscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:vault:sso-challenges",
    tag: WS_METHODS.vaultSubscribeSsoChallenges,
    transform: (stream) => stream.pipe(Stream.map((event) => event.challenges)),
  });

  const ssoChallenges = Atom.family((environmentId: EnvironmentId) =>
    ssoChallengesSubscription({ environmentId, input: {} }),
  );

  const ssoChallengesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<VaultSsoChallenge> =>
      AsyncResult.getOrElse(get(ssoChallenges(environmentId)), () => EMPTY_SSO_CHALLENGES),
    ).pipe(Atom.withLabel(`environment-data:vault:sso-challenges-value:${environmentId}`)),
  );

  const refreshSnapshot = (
    target: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId: target.environmentId, input: {} }));
    });

  return {
    snapshot,
    ssoChallenges,
    ssoChallengesAtom,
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
    upsertWebCredential: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:upsert-web-credential",
      tag: WS_METHODS.vaultUpsertWebCredential,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    deleteWebCredential: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:delete-web-credential",
      tag: WS_METHODS.vaultDeleteWebCredential,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    startPasskeyRegistration: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:start-passkey-registration",
      tag: WS_METHODS.vaultStartPasskeyRegistration,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    cancelPasskeyRegistration: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:cancel-passkey-registration",
      tag: WS_METHODS.vaultCancelPasskeyRegistration,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    revokePasskey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:revoke-passkey",
      tag: WS_METHODS.vaultRevokePasskey,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    deletePasskey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:delete-passkey",
      tag: WS_METHODS.vaultDeletePasskey,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    respondSsoChallenge: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:respond-sso-challenge",
      tag: WS_METHODS.vaultRespondSsoChallenge,
      onSuccess: (target, registry) => refreshSnapshot(target, registry),
    }),
    startCliSsoLogin: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:start-cli-sso-login",
      tag: WS_METHODS.vaultStartCliSsoLogin,
    }),
    discoverLocalClis: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:discover-local-clis",
      tag: WS_METHODS.vaultDiscoverLocalClis,
    }),
    previewTotpCode: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:vault:preview-totp-code",
      tag: WS_METHODS.vaultPreviewTotpCode,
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
