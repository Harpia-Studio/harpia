import { createAiMemoryEnvironmentAtoms } from "@t3tools/client-runtime/state/ai-memory";

import { connectionAtomRuntime } from "../connection/runtime";

export const aiMemoryEnvironment = createAiMemoryEnvironmentAtoms(connectionAtomRuntime);
