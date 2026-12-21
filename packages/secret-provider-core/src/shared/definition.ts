import { SecretProviderKind } from "@harpia/contracts";
import * as Schema from "effect/Schema";

/** What clients and the server both need to know about one kind of secret provider. */
export interface SecretProviderDefinition<Config = unknown> {
  readonly kind: SecretProviderKind;
  readonly label: string;
  readonly configSchema: Schema.Codec<Config, unknown>;
  /** Whether `reference` is syntax this kind can read. */
  readonly isReference: (reference: string) => boolean;
  readonly referencePlaceholder: string;
  readonly invalidReferenceMessage: string;
}

export const defineSecretProvider = <Config>(
  definition: SecretProviderDefinition<Config>,
): SecretProviderDefinition<Config> => definition;

export interface SecretProviderDefinitionRegistry {
  readonly definitions: ReadonlyArray<SecretProviderDefinition>;
  readonly find: (kind: string) => SecretProviderDefinition | undefined;
}

export function makeSecretProviderDefinitionRegistry(
  definitions: ReadonlyArray<SecretProviderDefinition>,
): SecretProviderDefinitionRegistry {
  const byKind = new Map<string, SecretProviderDefinition>();
  for (const definition of definitions) {
    if (byKind.has(definition.kind)) {
      throw new Error(`Secret provider '${definition.kind}' is defined more than once.`);
    }
    byKind.set(definition.kind, definition);
  }
  return { definitions, find: (kind) => byKind.get(kind) };
}

export const LocalVaultSecretProviderConfig = Schema.Struct({});
export type LocalVaultSecretProviderConfig = typeof LocalVaultSecretProviderConfig.Type;

const LOCAL_VAULT_REFERENCE_PATTERN = /^vault:\/\/[A-Za-z0-9_./:-]+$/;
const LOCAL_VAULT_MAX_REFERENCE_LENGTH = 1024;

export const localVaultSecretProviderDefinition = defineSecretProvider({
  kind: SecretProviderKind.make("local_vault"),
  label: "Harpia Local Vault",
  configSchema: LocalVaultSecretProviderConfig,
  isReference: (reference) =>
    reference.length <= LOCAL_VAULT_MAX_REFERENCE_LENGTH &&
    LOCAL_VAULT_REFERENCE_PATTERN.test(reference),
  referencePlaceholder: "vault://global/MY_SECRET",
  invalidReferenceMessage:
    "Use a Harpia Local Vault reference like vault://global/MY_SECRET or vault://project/<projectId>/MY_SECRET.",
});
