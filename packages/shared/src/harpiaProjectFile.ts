import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { HarpiaProjectFile } from "@harpia/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const HarpiaProjectFileFromJson = fromLenientJson(HarpiaProjectFile);

const decodeHarpiaProjectFile = Schema.decodeExit(HarpiaProjectFileFromJson);

export function parseHarpiaProjectFile(contents: string): HarpiaProjectFile | null {
  const decoded = decodeHarpiaProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}
