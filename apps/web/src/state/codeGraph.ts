import { createCodeGraphEnvironmentAtoms } from "@harpia/client-runtime/state/code-graph";

import { connectionAtomRuntime } from "../connection/runtime";

export const codeGraphEnvironment = createCodeGraphEnvironmentAtoms(connectionAtomRuntime);
