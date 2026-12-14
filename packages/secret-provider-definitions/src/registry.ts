import {
  localVaultSecretProviderDefinition,
  makeSecretProviderDefinitionRegistry,
} from "@harpia/secret-provider-core/shared/definition";
import * as OnePassword from "@harpia/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
  localVaultSecretProviderDefinition,
]);
