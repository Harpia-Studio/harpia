import { createCollabEnvironmentAtoms } from "@harpia/client-runtime/state/collab";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const collabEnvironment = createCollabEnvironmentAtoms(connectionAtomRuntime);
