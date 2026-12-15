import { createCollabEnvironmentAtoms } from "@harpia/client-runtime/state/collab";

import { connectionAtomRuntime } from "../connection/runtime";

export const collabEnvironment = createCollabEnvironmentAtoms(connectionAtomRuntime);
