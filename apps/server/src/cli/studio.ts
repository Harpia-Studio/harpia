import { DbSourceFormat } from "@harpia/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { introspectDirectoryOrGitRef } from "../studio/DbIntrospector.ts";
import { diffDbSchemas } from "../studio/DbSchemaDiff.ts";
import { lintUiSources } from "../studio/UiLint.ts";

const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeFormat = Schema.decodeUnknownOption(DbSourceFormat);

const dbIntrospectCommand = Command.make("introspect", {
  path: Argument.String("path"),
  format: Flag.String("format").pipe(Flag.withDefault("auto")),
  ref: Flag.String("ref").pipe(Flag.optional),
  beforeRef: Flag.String("before-ref").pipe(Flag.optional),
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription(
    "Introspect a database schema offline (and optionally diff against a Git ref).",
  ),
  Command.withHandler(
    Effect.fn("cli.studio.db.introspect")(function* (flags) {
      const format = Option.getOrElse(decodeFormat(flags.format), () => "auto" as const);
      const schema = introspectDirectoryOrGitRef({
        path: flags.path,
        format,
        gitRef: Option.isSome(flags.ref) ? flags.ref.value : null,
      });
      const diff = Option.isSome(flags.beforeRef)
        ? diffDbSchemas(
            introspectDirectoryOrGitRef({
              path: flags.path,
              format,
              gitRef: flags.beforeRef.value,
            }),
            schema,
          )
        : null;

      if (flags.json) {
        yield* Console.log(yield* encodeUnknownJson({ schema, diff }));
        return;
      }

      yield* Console.log(
        `Format: ${schema.format} | Tables: ${schema.tables.length} | Source: ${schema.sourceLabel}`,
      );
      for (const table of schema.tables) {
        yield* Console.log(
          `  - ${table.name} (${table.columns.length} cols, ${table.foreignKeys.length} FKs, ${table.indexes.length} indexes)`,
        );
      }
      if (diff) {
        yield* Console.log("");
        yield* Console.log(diff.summaryMarkdown);
        for (const risk of diff.risks) {
          yield* Console.log(`  [${risk.severity.toUpperCase()}] ${risk.code}: ${risk.message}`);
        }
      }
    }),
  ),
);

const uiLintCommand = Command.make("lint", {
  file: Argument.String("file"),
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Run deterministic anti-slop UI craft checks on a file."),
  Command.withHandler(
    Effect.fn("cli.studio.ui.lint")(function* (flags) {
      const fs = yield* FileSystem.FileSystem;
      const content = yield* fs.readFileString(flags.file);
      const report = lintUiSources([{ file: flags.file, content }]);
      if (flags.json) {
        yield* Console.log(yield* encodeUnknownJson(report));
        return;
      }
      yield* Console.log(
        `Scanned ${report.scannedFiles} file(s): ${report.errorCount} error(s), ${report.warningCount} warning(s)`,
      );
      for (const issue of report.issues) {
        yield* Console.log(
          `  [${issue.severity.toUpperCase()}] ${issue.rule} (L${issue.line ?? 0}): ${issue.message}`,
        );
      }
    }),
  ),
);

const dbSubcommand = Command.make("db").pipe(
  Command.withDescription("Offline database schema introspection and migration diffing."),
  Command.withSubcommands([dbIntrospectCommand]),
);

const uiSubcommand = Command.make("ui").pipe(
  Command.withDescription("UI Studio static anti-slop linting and inspection."),
  Command.withSubcommands([uiLintCommand]),
);

export const studioCommand = Command.make("studio").pipe(
  Command.withDescription("Harpia Studio: UI craft linting and offline database schema diagrams."),
  Command.withSubcommands([uiSubcommand, dbSubcommand]),
);
