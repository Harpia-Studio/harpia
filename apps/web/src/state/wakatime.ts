import { createWakaTimeEnvironmentAtoms } from "@t3tools/client-runtime/state/wakatime";

import { connectionAtomRuntime } from "../connection/runtime";

export const wakatimeEnvironment = createWakaTimeEnvironmentAtoms(connectionAtomRuntime);
