import { createGlobalRulesEnvironmentAtoms } from "@t3tools/client-runtime/state/global-rules";

import { connectionAtomRuntime } from "../connection/runtime";

export const globalRulesEnvironment = createGlobalRulesEnvironmentAtoms(connectionAtomRuntime);
