import { createProjectPolicyEnvironmentAtoms } from "@harpia/client-runtime/state/project-policy";

import { connectionAtomRuntime } from "../connection/runtime";

export const projectPolicyEnvironment = createProjectPolicyEnvironmentAtoms(connectionAtomRuntime);
