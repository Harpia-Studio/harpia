import {
  HARPIA_PROJECT_FILE_NAME,
  type EnvironmentId,
  type HarpiaProjectFile,
  type HarpiaProjectFileScript,
} from "@harpia/contracts";
import { parseHarpiaProjectFile } from "@harpia/shared/harpiaProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<HarpiaProjectFileScript> = [];

export interface HarpiaProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: HarpiaProjectFile | null;
  scripts: ReadonlyArray<HarpiaProjectFileScript>;
  refresh: () => void;
}

export function useHarpiaProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): HarpiaProjectFileState {
  const query = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    HARPIA_PROJECT_FILE_NAME,
    cwd !== null,
  );
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseHarpiaProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
