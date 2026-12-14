import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { HARPIA_PROJECT_FILE_NAME, type HarpiaProjectFile } from "@harpia/contracts";
import { HarpiaProjectFileFromJson } from "@harpia/shared/harpiaProjectFile";

const decodeHarpiaProjectFileJson = Schema.decodeEffect(HarpiaProjectFileFromJson);

export class HarpiaProjectFileLoadError extends Schema.TaggedError<HarpiaProjectFileLoadError>()(
  "HarpiaProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${HARPIA_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class HarpiaProjectFileLoader extends Context.Service<
  HarpiaProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<HarpiaProjectFile>>;
  }
>()("harpia/project/HarpiaProjectFileLoader") {}

const logHarpiaProjectFileLoadError = (error: HarpiaProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: HarpiaProjectFileLoader["Service"]["load"] = Effect.fn(
    "HarpiaProjectFileLoader.load",
  )(function* (workspaceRoot) {
    const filePath = path.join(workspaceRoot, HARPIA_PROJECT_FILE_NAME);
    const raw = yield* fileSystem.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : logHarpiaProjectFileLoadError(
                new HarpiaProjectFileLoadError({
                  operation: "read",
                  workspaceRoot,
                  filePath,
                  cause: error,
                }),
              ).pipe(Effect.as(Option.none<string>())),
      }),
    );
    if (Option.isNone(raw)) {
      return Option.none<HarpiaProjectFile>();
    }
    return yield* decodeHarpiaProjectFileJson(raw.value).pipe(
      Effect.asSome,
      Effect.catchTags({
        SchemaError: (error) =>
          logHarpiaProjectFileLoadError(
            new HarpiaProjectFileLoadError({
              operation: "decode",
              workspaceRoot,
              filePath,
              cause: error,
            }),
          ).pipe(Effect.as(Option.none<HarpiaProjectFile>())),
      }),
    );
  });

  return HarpiaProjectFileLoader.of({ load });
});

export const layer = Layer.effect(HarpiaProjectFileLoader, make);
