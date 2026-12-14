import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.harpia/dev");
      assert.equal(production.stateDir, "/Users/alice/.harpia/userdata");
    }),
  );

  it.effect("isolates packaged preview builds side-by-side from stable and nightly", () =>
    Effect.gen(function* () {
      const preview = yield* makeEnvironment({
        isPackaged: true,
        appVersion: "0.1.16-preview.20261213.1",
      });
      const prPreview = yield* makeEnvironment({
        isPackaged: true,
        appVersion: "0.1.16-pr.42.1",
      });
      const explicitHomePreview = yield* makeEnvironment(
        {
          isPackaged: true,
          appVersion: "0.1.16-preview.20261213.1",
        },
        { T3CODE_HOME: "/custom/preview-home" },
      );
      const nightly = yield* makeEnvironment({
        isPackaged: true,
        appVersion: "0.1.16-nightly.20261213.1",
      });

      assert.equal(preview.isPreview, true);
      assert.equal(preview.branding.stageLabel, "Preview");
      assert.equal(preview.displayName, "Harpia (Preview)");
      assert.equal(preview.baseDir, "/Users/alice/.harpia-preview");
      assert.equal(preview.stateDir, "/Users/alice/.harpia-preview/userdata");
      assert.equal(preview.appUserModelId, "dev.getharpia.harpia.preview");
      assert.equal(preview.linuxDesktopEntryName, "dev.getharpia.Harpia.Preview.desktop");

      assert.equal(prPreview.isPreview, true);
      assert.equal(prPreview.baseDir, "/Users/alice/.harpia-preview");
      assert.equal(explicitHomePreview.baseDir, "/custom/preview-home");
      assert.equal(explicitHomePreview.stateDir, "/custom/preview-home/userdata");

      assert.equal(nightly.isPreview, false);
      assert.equal(nightly.branding.stageLabel, "Nightly");
      assert.equal(nightly.baseDir, "/Users/alice/.harpia");
      assert.equal(nightly.appUserModelId, "dev.getharpia.harpia");
      assert.equal(nightly.linuxDesktopEntryName, "dev.getharpia.Harpia.desktop");
    }),
  );
});
