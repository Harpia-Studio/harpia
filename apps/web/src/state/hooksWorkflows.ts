import { createHooksWorkflowsEnvironmentAtoms } from "@harpia/client-runtime/state/hooks-workflows";

import { connectionAtomRuntime } from "../connection/runtime";

export const hooksWorkflowsEnvironment =
  createHooksWorkflowsEnvironmentAtoms(connectionAtomRuntime);
