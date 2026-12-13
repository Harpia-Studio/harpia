import { createProjectPolicyEnvironmentAtoms } from "@t3tools/client-runtime/state/project-policy";

import { connectionAtomRuntime } from "../connection/runtime";

export const projectPolicyEnvironment = createProjectPolicyEnvironmentAtoms(connectionAtomRuntime);
