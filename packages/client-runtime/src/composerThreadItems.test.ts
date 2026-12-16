import { EnvironmentId, ProjectId, ProjectSearchEntriesInput, ThreadId } from "@harpia/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  COMPOSER_PATH_SEARCH_LIMIT_MOBILE,
  COMPOSER_PATH_SEARCH_LIMIT_WEB,
  COMPOSER_PATH_SEARCH_ORDERING,
  dedupeComposerProjectItems,
  hasContiguousPathSections,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
  type ComposerProjectCandidate,
  type ComposerThreadCandidate,
} from "./composerThreadItems.ts";

const environmentId = EnvironmentId.make("env-composer");

it("references projects by their host folder, leaving out other machines, archives and scratch", () => {
  const project: ComposerProjectCandidate = {
    id: ProjectId.make("common"),
    environmentId,
    title: "Common library",
    workspaceRoot: "/work/Shared code",
  };
  const projects = [
    project,
    { ...project, id: ProjectId.make("remote"), environmentId: EnvironmentId.make("other") },
    { ...project, id: ProjectId.make("archived"), archivedAt: "2026-10-01T00:00:00.000Z" },
    { ...project, id: ProjectId.make("scratch"), isScratch: true as const },
  ];
  const expected = [
    {
      id: "project:env-composer:common",
      type: "path",
      path: "/work/Shared code",
      label: "Common library",
      description: "/work/Shared code",
    },
  ];
  expect(matchComposerProjectItems({ projects, environmentId, query: " COMMON " })).toEqual(
    expected,
  );
  expect(matchComposerProjectItems({ projects, environmentId, query: "shared" })).toEqual(expected);
  expect(matchComposerProjectItems({ projects, environmentId, query: "" })).toEqual([]);
  expect(matchComposerProjectItems({ projects, environmentId, query: "missing" })).toEqual([]);
});

function shell(
  id: string,
  title: string,
  overrides: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate {
  return {
    environmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: null,
    archivedAt: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

it("ranks thread mentions like the palette and leaves out subagent, remote-delegate, and departed threads", () => {
  const items = matchComposerThreadItems({
    shells: [
      shell("newer-mid-word", "Remodel the settings page", {
        updatedAt: "2026-10-20T00:00:00.000Z",
      }),
      shell("word", "Fix model picker"),
      shell("subagent", "Model review", {
        lineage: {
          rootThreadId: ThreadId.make("word"),
          parentThreadId: ThreadId.make("word"),
          relationshipToParent: "subagent",
        },
      }),
      shell("remote-delegate", "Model task", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-parent"),
          threadId: ThreadId.make("parent"),
          title: "Model task",
        },
      }),
      shell("departed", "Model handoff", {
        handoff: {
          handoffId: "h-1",
          state: "departed",
          environmentId: EnvironmentId.make("env-dest"),
          label: "Dest",
          threadId: ThreadId.make("dest"),
        },
      }),
      shell("other-environment", "Model docs", { environmentId: EnvironmentId.make("env-other") }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "model",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map((item) => item.thread.threadId)).toEqual(["word", "newer-mid-word"]);
});

it("also offers threads on linked machines, naming the machine, but no other machine's", () => {
  const vps = EnvironmentId.make("env-vps");
  const items = matchComposerThreadItems({
    shells: [
      shell("here", "Deploy script"),
      shell("there", "Deploy script", { environmentId: vps }),
      shell("unlinked", "Deploy notes", { environmentId: EnvironmentId.make("env-unlinked") }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: null,
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, label, description }) => ({ thread, label, description }))).toEqual([
    { thread: { environmentId, threadId: "here" }, label: "Deploy script", description: "Thread" },
    {
      thread: { environmentId: vps, threadId: "there" },
      label: "Deploy script",
      description: "Thread on Hetzner VPS",
    },
  ]);

  const sameIdItems = matchComposerThreadItems({
    shells: [
      shell("same", "Deploy script"),
      shell("same", "Deploy script", { environmentId: vps }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: ThreadId.make("same"),
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(sameIdItems.map(({ thread, description }) => ({ thread, description }))).toEqual([
    {
      thread: { environmentId: vps, threadId: "same" },
      description: "Thread on Hetzner VPS",
    },
  ]);
});

describe("matchComposerEnvironmentItems", () => {
  const environments = [
    { environmentId: EnvironmentId.make("env-here"), label: "Laptop", machine: "laptop" },
    { environmentId: EnvironmentId.make("env-vps"), label: "Hetzner VPS", machine: "cloud" },
    { environmentId: EnvironmentId.make("env-mini"), label: "Mac mini", machine: "mac-mini" },
  ] as const;

  it("offers the other machines matching the query, never the composer's own", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "  vps ",
      }),
    ).toEqual([
      {
        id: "environment:env-vps",
        type: "environment",
        environmentId: "env-vps",
        machine: "cloud",
        label: "Hetzner VPS",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "lap",
      }),
    ).toEqual([]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
      }),
    ).toEqual([]);
    const labelsFor = (label: string, query: string) =>
      matchComposerEnvironmentItems({
        environments: [
          { environmentId: EnvironmentId.make("env-other"), label, machine: "laptop" },
        ],
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query,
      }).map((item) => item.label);
    expect(labelsFor("Ada’s MacBook Pro", "ada's")).toEqual(["Ada’s MacBook Pro"]);
    expect(labelsFor("Café Mac", "cafe")).toEqual(["Café Mac"]);
  });
});

describe("composer path search defaults and project deduplication", () => {
  it("exports directories-first defaults and wire-compatible ProjectSearchEntriesInput decoding", () => {
    expect(COMPOSER_PATH_SEARCH_ORDERING).toBe("directoriesFirst");
    expect(COMPOSER_PATH_SEARCH_LIMIT_WEB).toBe(80);
    expect(COMPOSER_PATH_SEARCH_LIMIT_MOBILE).toBe(20);

    const decode = Schema.decodeUnknownSync(ProjectSearchEntriesInput);
    expect(decode({ cwd: "/work/repos", query: "frontend", limit: 20 })).toEqual({
      cwd: "/work/repos",
      query: "frontend",
      limit: 20,
    });
    expect(
      decode({
        cwd: "/work/repos",
        query: "frontend",
        limit: 80,
        ordering: "directoriesFirst",
      }),
    ).toEqual({
      cwd: "/work/repos",
      query: "frontend",
      limit: 80,
      ordering: "directoriesFirst",
    });
  });

  it("deduplicates matched project items against workspace directories across POSIX and Windows paths", () => {
    const posixProjects = [
      { id: "p1", path: "/work/bidchex-repos/bidchex-frontend/" },
      { id: "p2", path: "/work/bidchex-repos/bidchex-backend" },
      { id: "p3", path: "/other/standalone" },
    ];
    expect(
      dedupeComposerProjectItems({
        projectItems: posixProjects,
        workspaceDirectoryPaths: ["./bidchex-frontend/", "bidchex-backend"],
        cwd: "/work/bidchex-repos/",
      }).map((item) => item.id),
    ).toEqual(["p3"]);

    const windowsProjects = [
      { id: "w1", path: "C:\\Work\\BidChex\\bidchex-frontend\\" },
      { id: "w2", path: "C:/Work/BidChex/bidchex-mobile" },
    ];
    expect(
      dedupeComposerProjectItems({
        projectItems: windowsProjects,
        workspaceDirectoryPaths: ["BIDCHEX-FRONTEND/"],
        cwd: "C:\\Work\\BidChex\\",
      }).map((item) => item.id),
    ).toEqual(["w2"]);
  });

  it("requires contiguous [other*, directory+, file+] ordering before showing path section headers", () => {
    const other = { type: "thread" as const };
    const dir = { type: "path" as const, kind: "directory" as const };
    const file = { type: "path" as const, kind: "file" as const };

    expect(hasContiguousPathSections([dir, file])).toBe(true);
    expect(hasContiguousPathSections([other, dir, dir, file, file])).toBe(true);

    expect(hasContiguousPathSections([])).toBe(false);
    expect(hasContiguousPathSections([dir, dir])).toBe(false);
    expect(hasContiguousPathSections([file, file])).toBe(false);
    expect(hasContiguousPathSections([file, dir])).toBe(false);
    expect(hasContiguousPathSections([file, dir, file, dir])).toBe(false);
    expect(hasContiguousPathSections([dir, file, dir])).toBe(false);
    expect(hasContiguousPathSections([dir, other, file])).toBe(false);
    expect(hasContiguousPathSections([dir, file, other])).toBe(false);
  });
});
