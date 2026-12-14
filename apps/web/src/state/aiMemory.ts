import { createAiMemoryEnvironmentAtoms } from "@harpia/client-runtime/state/ai-memory";

import { connectionAtomRuntime } from "../connection/runtime";

export const aiMemoryEnvironment = createAiMemoryEnvironmentAtoms(connectionAtomRuntime);
