import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(harpiaHome: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(harpiaHome)) {
    return Option.none();
  }
  const trimmed = harpiaHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly harpiaHome: Option.Option<string>;
  readonly isPreview?: boolean;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.harpiaHome), () =>
    input.joinPath(input.homeDirectory, input.isPreview ? ".harpia-preview" : ".harpia"),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly harpiaHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.harpiaHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
