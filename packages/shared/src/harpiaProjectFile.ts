import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { HarpiaProjectFile, T3_PROJECT_FILE_SCHEMA_URL } from "@harpia/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const HarpiaProjectFileFromJson = fromLenientJson(HarpiaProjectFile);

const decodeHarpiaProjectFile = Schema.decodeExit(HarpiaProjectFileFromJson);

export function parseHarpiaProjectFile(contents: string): HarpiaProjectFile | null {
  const decoded = decodeHarpiaProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildHarpiaProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(HarpiaProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: T3_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
