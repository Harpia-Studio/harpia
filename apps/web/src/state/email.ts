import { createEmailEnvironmentAtoms } from "@harpia/client-runtime/state/email";

import { connectionAtomRuntime } from "../connection/runtime";

export const emailEnvironment = createEmailEnvironmentAtoms(connectionAtomRuntime);
