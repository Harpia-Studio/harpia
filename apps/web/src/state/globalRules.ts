import { createGlobalRulesEnvironmentAtoms } from "@harpia/client-runtime/state/global-rules";

import { connectionAtomRuntime } from "../connection/runtime";

export const globalRulesEnvironment = createGlobalRulesEnvironmentAtoms(connectionAtomRuntime);
