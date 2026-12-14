import { createWakaTimeEnvironmentAtoms } from "@harpia/client-runtime/state/wakatime";

import { connectionAtomRuntime } from "../connection/runtime";

export const wakatimeEnvironment = createWakaTimeEnvironmentAtoms(connectionAtomRuntime);
