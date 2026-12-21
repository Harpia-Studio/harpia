import { OtlpHeadersFromString, OtlpProtocol } from "@harpia/shared/observability";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

export const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalBoolean = (name: string) =>
  Config.Boolean(name).pipe(Config.option, Config.map(Option.getOrElse(() => false)));

const commaSeparatedStrings = (name: string) =>
  trimmedString(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  harpiaHome: trimmedString("HARPIA_HOME"),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  appUserModelIdOverride: trimmedString("HARPIA_DESKTOP_APP_USER_MODEL_ID"),
  devRemoteHarpiaServerEntryPath: trimmedString("HARPIA_DEV_REMOTE_HARPIA_SERVER_ENTRY_PATH"),
  configuredBackendPort: Config.Port("HARPIA_PORT").pipe(Config.option),
  commitHashOverride: trimmedString("HARPIA_COMMIT_HASH"),
  desktopLanHostOverride: trimmedString("HARPIA_DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedStrings("HARPIA_DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedString("HARPIA_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedString("HARPIA_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedString("HARPIA_OTLP_LOGS_URL"),
  otlpExportIntervalMs: Config.Int("HARPIA_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "HARPIA_OTLP_HEADERS").pipe(Config.option),
  otlpProtocol: Config.schema(OtlpProtocol, "HARPIA_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  desktopLauncherPath: trimmedString("HARPIA_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: optionalBoolean("HARPIA_DISABLE_AUTO_UPDATE"),
  mockUpdates: optionalBoolean("HARPIA_DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: Config.Port("HARPIA_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(
    Config.withDefault(3000),
  ),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
