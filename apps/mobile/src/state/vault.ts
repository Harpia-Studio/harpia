import { createVaultEnvironmentAtoms } from "@harpia/client-runtime/state/vault";

import { connectionAtomRuntime } from "../connection/runtime";

export const vaultEnvironment = createVaultEnvironmentAtoms(connectionAtomRuntime);
