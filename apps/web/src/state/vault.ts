import { createVaultEnvironmentAtoms } from "@t3tools/client-runtime/state/vault";

import { connectionAtomRuntime } from "../connection/runtime";

export const vaultAtoms = createVaultEnvironmentAtoms(connectionAtomRuntime);
