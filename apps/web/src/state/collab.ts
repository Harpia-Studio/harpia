import { createCollabEnvironmentAtoms } from "@harpia/client-runtime/state/collab";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";

export const collabEnvironment = createCollabEnvironmentAtoms(connectionAtomRuntime);

export const selectedCollabThreadIdAtom = Atom.make<string | null>(null);

export const creatingCollabThreadAtom = Atom.make(false);

export const collabUnreadCountAtom = Atom.make(0);
