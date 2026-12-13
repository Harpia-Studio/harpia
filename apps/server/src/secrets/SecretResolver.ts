import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import { localVaultSecretProviderDefinition } from "@t3tools/secret-provider-core/shared/definition";
import { SecretProviderId, SecretProviderKind, type ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "./secretProviderDefinitions.ts";
import * as Settings from "../serverSettings.ts";
import * as VaultService from "../vault/VaultService.ts";

const BUILT_IN_LOCAL_VAULT_PROVIDER_ID = SecretProviderId.make("local_vault");

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    const vaultService = yield* Effect.serviceOption(VaultService.VaultService);
    const localVaultDriver = Option.isSome(vaultService)
      ? [
          defineSecretProviderDriver({
            kind: SecretProviderKind.make("local_vault"),
            definition: localVaultSecretProviderDefinition,
            read: (_config, references) =>
              Effect.forEach(references, (ref) => vaultService.value.resolveReference(ref)),
          }),
        ]
      : [];
    return SecretResolverCore.layer({
      drivers: [...BUILT_IN_SECRET_PROVIDER_DRIVER_LIST, ...localVaultDriver],
      secretProviders: serverSettings.getSettings.pipe(
        Effect.map((settings): ServerSettings["secretProviders"] =>
          Option.isSome(vaultService) &&
          !Object.hasOwn(settings.secretProviders, BUILT_IN_LOCAL_VAULT_PROVIDER_ID)
            ? {
                ...settings.secretProviders,
                [BUILT_IN_LOCAL_VAULT_PROVIDER_ID]: {
                  kind: SecretProviderKind.make("local_vault"),
                  label: "T3 Local Vault",
                  config: {},
                },
              }
            : settings.secretProviders,
        ),
        Effect.orElseSucceed((): ServerSettings["secretProviders"] => ({})),
      ),
    });
  }),
);
