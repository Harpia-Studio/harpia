import { FileFinder, type GrepResult, type Score, type WatchEvent } from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@harpia/shared/HostProcess";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

const testLayer = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

afterEach(() => {
  vi.restoreAllMocks();
});

it.live("keeps leading file filters in case-insensitive regex searches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "harpia-search-regex-filters-",
    });
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.makeDirectory(path.join(cwd, "other"));
    yield* fileSystem.writeFileString(path.join(cwd, "src/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "src/api.ts"), "fetch('/API/Users')\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.js"), "HELLO\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string) =>
      searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      });
    const paths = (query: string) =>
      search(query).pipe(
        Effect.map((result) => result.matches.map((match) => match.path).toSorted()),
      );

    expect(yield* paths("src/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("!other/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("*.js hel+o")).toEqual(["other/app.js"]);
    expect(yield* paths("Api/uSERS")).toEqual(["src/api.ts"]);
    expect(yield* paths("src/ api/users")).toEqual(["src/api.ts"]);
    expect(yield* paths("/api/")).toEqual(["src/api.ts"]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("answers content searches with git grep while a slow content index builds", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const repoRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "harpia-content-warmup-",
    });
    yield* vcsProcess.run({
      operation: "test.gitInit",
      command: "git",
      args: ["init"],
      cwd: repoRoot,
    });
    // User git config must not change git grep's records or make it refuse --untracked.
    for (const setting of ["grep.column", "grep.fullName", "submodule.recurse"]) {
      yield* vcsProcess.run({
        operation: "test.gitConfig",
        command: "git",
        args: ["config", setting, "true"],
        cwd: repoRoot,
      });
    }
    const cwd = path.join(repoRoot, "project");
    yield* fileSystem.makeDirectory(cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\ndata/\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/a.ts"),
      "const Needle = 1;\r\nneedles(a.b);\nnone\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "needle\n");
    // fff leaves out what `.ignore` excludes, so git results must leave it out too.
    yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n!data/\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "out/deep"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "out/deep/g.txt"), "needle\n");
    // Git grep reads a file whole, so it must not be given one over fff's 10 MiB cap: untracked,
    // under a folder `.ignore` re-includes, or tracked with a small blob behind a clean filter.
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 64, " ");
    oversized.write("needle kiwi\n");
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess.run({ operation: "test.git", command: "git", args, cwd });
    yield* fileSystem.writeFile(path.join(cwd, "oversized.txt"), oversized);
    yield* fileSystem.makeDirectory(path.join(cwd, "data"));
    yield* fileSystem.writeFile(path.join(cwd, "data/large.txt"), oversized);
    yield* fileSystem.writeFileString(path.join(cwd, "data/small.txt"), "kiwi\n");
    yield* git("config", "filter.pointer.clean", "git hash-object --stdin");
    yield* fileSystem.writeFileString(
      path.join(repoRoot, ".git/info/attributes"),
      "*.bin filter=pointer\n",
    );
    yield* fileSystem.writeFile(path.join(cwd, "filtered.bin"), oversized);
    yield* git("add", "filtered.bin");

    let isWarmupComplete = false;
    const grep = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [],
        totalMatched: 0,
        totalFilesSearched: 0,
        totalFiles: 0,
        filteredFileCount: 0,
        nextCursor: null,
      } satisfies GrepResult,
    }));
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
      getScanProgressAsync: async () => ({
        ok: true as const,
        value: { isScanning: false, isWarmupComplete },
      }),
      watchAsync: async () => ({ ok: true as const, value: () => undefined }),
      grepAsync: grep,
    } as unknown as FileFinder;
    const noPcreFinder = {
      ...finder,
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create")
      .mockReturnValueOnce({ ok: true, value: finder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder });

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      searchIndex.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
        ...input,
      });

    expect(yield* search({})).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
        {
          path: "src/a.ts",
          lineNumber: 2,
          lineContent: "needles(a.b);",
          matchRanges: [{ start: 0, end: 6 }],
        },
      ],
      truncated: false,
    });
    expect((yield* search({ caseSensitive: true, wholeWord: true })).matches).toEqual([]);
    expect((yield* search({ query: "kiwi" })).matches.map((match) => match.path)).toEqual([
      "data/small.txt",
    ]);
    expect((yield* search({ query: "a.b" })).matches.map((match) => match.matchRanges)).toEqual([
      [{ start: 8, end: 11 }],
    ]);
    expect(
      (yield* search({ query: "ne+dles?", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }], [{ start: 0, end: 7 }]]);
    // Git's match text can end on the `\r` of a CRLF line.
    expect(
      (yield* search({ query: "needle|1;.*", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [
        { start: 6, end: 12 },
        { start: 15, end: 17 },
      ],
      [{ start: 0, end: 6 }],
    ]);
    expect(
      (yield* search({ query: "\\r", useRegex: true })).matches.map((match) => match.matchRanges),
    ).toEqual([[]]);
    expect(
      (yield* search({ query: "[a-z]e", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [{ start: 4, end: 6 }],
      [
        { start: 6, end: 8 },
        { start: 10, end: 12 },
      ],
      [
        { start: 0, end: 2 },
        { start: 4, end: 6 },
      ],
      [{ start: 2, end: 4 }],
    ]);
    const invalid = yield* search({ query: "a.b(", useRegex: true });
    expect(invalid.matches).toEqual([]);
    expect(invalid.regexFallbackError).toBeDefined();
    expect(yield* search({ limit: 1 })).toMatchObject({ truncated: true });
    expect(grep).not.toHaveBeenCalled();

    // When git cannot give regex results or their ranges, fff answers once ready instead.
    const failingGitIndex = (
      failingArgument: string,
      stderr: string,
      output: { readonly exitCode: number; readonly stdout: string } = {
        exitCode: 128,
        stdout: "",
      },
    ) =>
      WorkspaceSearchIndex.make(cwd, "content").pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              input.args.includes(failingArgument)
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(output.exitCode),
                    stdout: output.stdout,
                    stderr,
                    stdoutTruncated: output.exitCode === 0,
                    stderrTruncated: false,
                  })
                : vcsProcess.run(input),
          }),
        ),
      );
    const regexInput = {
      query: "ne+dles?",
      limit: 10,
      caseSensitive: false,
      wholeWord: true,
      useRegex: true,
    };
    const noPcreIndex = yield* failingGitIndex(
      "-P",
      "fatal: cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE\n",
    );
    expect((yield* noPcreIndex.searchContents(regexInput)).regexFallbackError).toBeUndefined();
    expect(grep).toHaveBeenCalledTimes(1);
    const noRangesIndex = yield* failingGitIndex("-o", "fatal: unexpected failure\n");
    yield* noRangesIndex.searchContents(regexInput);
    expect(grep).toHaveBeenCalledTimes(2);
    // Ranges output cut off after line 1: line 2 is left out and the result says so.
    const cutRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00007\u0000Needle\nsrc/a.ts\u00002",
    });
    expect(yield* cutRangesIndex.searchContents(regexInput)).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
      ],
      truncated: true,
    });
    // A column that does not point at its text (a file edited between the two runs, or invalid
    // UTF-8 before the match) still lands on that text, never on other text.
    const staleRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00001\u0000Needle\n",
    });
    expect(
      (yield* staleRangesIndex.searchContents(regexInput)).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }]]);
    yield* fileSystem.writeFile(
      path.join(cwd, "src/latin1.ts"),
      new Uint8Array([...Buffer.from("caf"), 0xe9, ...Buffer.from(" needle needle\n")]),
    );
    expect(
      (yield* search({ query: "needle", wholeWord: true, useRegex: true })).matches.map((match) => [
        match.path,
        match.matchRanges,
      ]),
    ).toEqual([
      ["src/a.ts", [{ start: 6, end: 12 }]],
      [
        "src/latin1.ts",
        [
          { start: 5, end: 11 },
          { start: 12, end: 18 },
        ],
      ],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/latin1.ts"));
    // Outside a UTF-8 locale, git's `.` matches one byte of `中`.
    yield* fileSystem.writeFileString(path.join(cwd, "src/cjk.ts"), "x中 y\n");
    vi.stubEnv("LC_ALL", "C");
    const partialCharacter = yield* search({ query: "x.", wholeWord: true, useRegex: true }).pipe(
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
    expect(partialCharacter.matches.map((match) => [match.path, match.matchRanges])).toEqual([
      ["src/cjk.ts", [{ start: 0, end: 2 }]],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/cjk.ts"));

    // Lines longer than the 512-character cap are matched whole, then show only ranges that fit.
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/long.ts"),
      [
        `${" ".repeat(600)}token`,
        `${" ".repeat(507)}tokenized`,
        `é token ${"d".repeat(600)} token`,
        `é tokenized${" ".repeat(600)}token`,
        // The cap falls inside the emoji, so the shown line drops it whole.
        `token ${"a".repeat(505)}😀`,
      ].join("\n"),
    );
    const longLines = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      search({ query: "token", ...input }).pipe(
        Effect.map((result) =>
          result.matches.map((match) => [
            match.lineNumber,
            match.lineContent.length,
            match.matchRanges,
          ]),
        ),
      );
    const wholeWordLines = [
      [1, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, []],
      [5, 511, [{ start: 0, end: 5 }]],
    ];
    expect(yield* longLines({ wholeWord: true })).toEqual(wholeWordLines);
    expect(yield* longLines({ query: "tok+en", wholeWord: true, useRegex: true })).toEqual(
      wholeWordLines,
    );
    expect(yield* longLines({ query: "tok+en\\w*", useRegex: true })).toEqual([
      [1, 512, []],
      [2, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, [{ start: 2, end: 11 }]],
      [5, 511, [{ start: 0, end: 5 }]],
    ]);

    // Windows cannot name a file with a newline.
    if (HostProcess.Platform.defaultValue() !== "win32") {
      const newlinePath = "src/one\ntwo.txt";
      yield* fileSystem.writeFileString(path.join(cwd, newlinePath), "unique_lf_needle\n");
      for (const input of [
        { query: "unique_lf_needle" },
        { query: "unique_lf_n.+", useRegex: true },
      ]) {
        expect((yield* search({ ...input, caseSensitive: true })).matches).toEqual([
          {
            path: newlinePath,
            lineNumber: 1,
            lineContent: "unique_lf_needle",
            matchRanges: [{ start: 0, end: 16 }],
          },
        ]);
      }
      yield* fileSystem.remove(path.join(cwd, newlinePath));
    }

    // More oversized files than fit on git's command line: git would read the rest whole, so the
    // search waits for the index instead.
    yield* fileSystem.makeDirectory(path.join(cwd, "many"));
    for (let index = 0; index < 100; index += 1) {
      yield* fileSystem.link(
        path.join(cwd, "oversized.txt"),
        path.join(cwd, `many/${String(index).padEnd(200, "x")}.txt`),
      );
    }
    expect((yield* Effect.flip(search({})))._tag).toBe("WorkspaceSearchIndexScanTimedOut");
    yield* fileSystem.remove(path.join(cwd, "many"), { recursive: true });

    // Git would search a file filter as text, so a filtered query waits for the index.
    for (const query of ["src/ needle", "needle *.ts"]) {
      expect((yield* Effect.flip(search({ query })))._tag).toBe("WorkspaceSearchIndexScanTimedOut");
    }

    isWarmupComplete = true;
    yield* search({});
    expect(grep).toHaveBeenCalledTimes(3);
    expect(finder.destroy).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

// fff reads HOME on Linux and macOS but the user profile on Windows, so a temp HOME cannot stand in there.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses to index a workspace rooted at the home directory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "harpia-search-home-" }),
        );
        yield* fs.makeDirectory(path.join(home, "OneDrive", "Remix"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "OneDrive", "Remix", "part.stl"), "solid part\n");
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("HOME", home)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        const result = yield* WorkspaceSearchIndex.make(home).pipe(
          Effect.flatMap((searchIndex) => searchIndex.search("stl", 50, undefined, false)),
          Effect.map(({ entries }) => entries),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: (error) => Effect.succeed(error._tag),
          }),
        );

        expect(result).toBe("WorkspaceSearchIndexCreateFailed");
      }),
    ).pipe(Effect.provide(testLayer)),
);

// Real fff: the native whole-word pattern must return what the plain search and the JS word check did.
it.live.each([
  { query: "needle", caseSensitive: true, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
  { query: "NEEDLE", caseSensitive: false, expected: ["notes.md:1:0-6", "words.ts:2:0-6,8-14"] },
])("matches whole words in a real workspace for $query", ({ query, caseSensitive, expected }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-search-whole-word-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.ts"),
      "needleSuffix\nneedle, needle.\n\u00e9needle\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "notes.md"), "needle *.ts\n");
    yield* fileSystem.writeFileString(path.join(cwd, "fold.txt"), "\u017f\ns\n\u212a\nk\n");
    yield* fileSystem.writeFile(
      path.join(cwd, "unicode.txt"),
      Buffer.concat([
        Buffer.from(`${"wörldé\n".repeat(150)}wörld\nWöRLD “wörld”\nWÖRLD\nwörld²\n²`),
        Buffer.of(0xff, 0x0a, 0xff),
        Buffer.from("wörld"),
        Buffer.of(0xe2, 0x82, 0x0a),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query,
      limit: 500,
      caseSensitive,
      wholeWord: true,
      useRegex: false,
    });

    expect(
      result.matches
        .map(
          (match) =>
            `${match.path}:${match.lineNumber}:${match.matchRanges.map((range) => `${range.start}-${range.end}`).join(",")}`,
        )
        .toSorted(),
    ).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds indexed whole-word hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-search-long-line-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      [
        `${" ".repeat(600)}needle`,
        `${" ".repeat(600)}needleSuffix`,
        // The preview is cut right after these hits, and inside the é.
        `${" ".repeat(505)}needle\u00e9`,
        `${" ".repeat(506)}needle ${"x".repeat(100)}`,
        // Rust's `\b` takes `²` for a boundary; the JS word check does not.
        `${" ".repeat(600)}needle²`,
        "needleé x",
      ].join("\n"),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { query?: string; wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual([1, 2, 3, 4, 5, 6]);
    expect(yield* search({ wholeWord: true, useRegex: false })).toEqual([1, 4]);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // An empty alternative matches beside any space, which must not confirm a long line.
    expect(yield* search({ query: "needle|^", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    expect(yield* search({ query: "ne+dle", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // The shorter alternative must not hide the whole word that starts with it.
    const alternatives = yield* searchIndex.searchContents({
      query: "needle|needleé",
      limit: 10,
      caseSensitive: true,
      wholeWord: true,
      useRegex: true,
    });
    expect(alternatives.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
      [1, []],
      [3, []],
      [4, [{ start: 506, end: 512 }]],
      [6, [{ start: 0, end: 7 }]],
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds plain whole-word phrase hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-search-long-phrase-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      `${" ".repeat(600)}user.id\n${" ".repeat(600)}user.idle\n${" ".repeat(600)}User.Id here\n`,
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; caseSensitive: boolean }) =>
      searchIndex
        .searchContents({ query: "user.id", limit: 10, useRegex: false, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, caseSensitive: true })).toEqual([1, 2]);
    expect(yield* search({ wholeWord: true, caseSensitive: true })).toEqual([1]);
    expect(yield* search({ wholeWord: true, caseSensitive: false })).toEqual([1, 3]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds non-ASCII capitals as typed with match case off", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-search-capitals-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "notes.md"),
      "Über alles\nÜBER\nCafé au lait\nη οδος εδω\nÉCOLE/X\nécole/x\nStraße\nSTRAẞE\n",
    );
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.md"),
      `${"Überall\n".repeat(150)}Über\n`,
    );

    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(path.join(cwd, "src", "notes.rs"), "café");
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string, wholeWord = false, caseSensitive = false) =>
      searchIndex
        .searchContents({ query, limit: 10, caseSensitive, wholeWord, useRegex: false })
        .pipe(
          Effect.map((result) =>
            result.matches
              .filter((match) => wholeWord || match.path === "notes.md")
              .map(({ path, lineNumber, matchRanges }) => [path, lineNumber, matchRanges]),
          ),
        );

    const ueber = [
      ["notes.md", 1, [{ start: 0, end: 4 }]],
      ["notes.md", 2, [{ start: 0, end: 4 }]],
    ];
    expect(yield* search("Über")).toEqual(ueber);
    expect(yield* search("ÜBER")).toEqual(ueber);
    expect(yield* search("über")).toEqual(ueber);
    expect(yield* search("café")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("uber")).toEqual([]);
    expect(yield* search("über", false, true)).toEqual([]);
    // A lowered capital still finds the lowercase letter, final sigma included, as before.
    expect(yield* search("CAFÉ")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("ΟΔΟΣ")).toEqual([["notes.md", 4, [{ start: 2, end: 6 }]]]);
    // ß uppercases to SS in JavaScript, so ß and ẞ are paired by hand.
    const strasse = [
      ["notes.md", 7, [{ start: 0, end: 6 }]],
      ["notes.md", 8, [{ start: 0, end: 6 }]],
    ];
    expect(yield* search("straße")).toEqual(strasse);
    expect(yield* search("STRAẞE")).toEqual(strasse);
    // A whole word is still found past 100 lines that hold it inside longer words.
    expect(yield* search("Über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    expect(yield* search("über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    // A slash inside one word is text, not a path filter.
    const school = [
      ["notes.md", 5, [{ start: 0, end: 7 }]],
      ["notes.md", 6, [{ start: 0, end: 7 }]],
    ];
    expect(yield* search("ÉCOLE/X")).toEqual(school);
    expect(yield* search("école/x")).toEqual(school);
    for (const query of ["src/ café", "café src/", "*.rs café"]) {
      const result = yield* searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(result.matches.map(({ path, lineNumber }) => [path, lineNumber])).toEqual([
        ["src/notes.rs", 1],
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "whole-word regex search finds a word past 100 lines that hold it inside longer words",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-search-regex-cap-" });
      yield* fileSystem.writeFileString(
        path.join(cwd, "words.ts"),
        `${"getUserName\n".repeat(110)}getUser\n`,
      );

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const result = yield* searchIndex.searchContents({
        query: "get[U]ser",
        limit: 10,
        caseSensitive: true,
        wholeWord: true,
        useRegex: true,
      });
      expect(result.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
        [111, [{ start: 0, end: 7 }]],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("maps fff content match ranges on non-UTF-8 lines", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-search-non-utf8-" });
    yield* fileSystem.writeFile(
      path.join(cwd, "latin1.ts"),
      Buffer.concat([
        Buffer.from("caf"),
        Buffer.of(0xe9),
        Buffer.from(" needle\r\ncaf"),
        Buffer.of(0xe9, 0xe9),
        Buffer.from(" needle needle\r\n"),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(
          Effect.map((result) =>
            result.matches.map((match) => [match.lineNumber, match.matchRanges]),
          ),
        );
    const expected = [
      [1, [{ start: 5, end: 11 }]],
      [
        2,
        [
          { start: 6, end: 12 },
          { start: 13, end: 19 },
        ],
      ],
    ];
    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual(expected);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "content search reports a file past the per-file match cap as truncated in both backends",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-content-file-cap-" });
      yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "out"));
      yield* fileSystem.writeFileString(path.join(cwd, "dense.ts"), "overcap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "exact.ts"), "exactcap\n".repeat(100));
      yield* fileSystem.writeFileString(
        path.join(cwd, "whole.ts"),
        `${"wordcap\n".repeat(100)}${"wordcapExtra\n".repeat(20)}`,
      );
      yield* fileSystem.writeFileString(path.join(cwd, "out/dense.ts"), "igncap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "other.ts"), "overcap\nexactcap\nigncap\n");

      const create = vi.spyOn(FileFinder, "create");
      const scanProgress = vi
        .spyOn(FileFinder.prototype, "getScanProgressAsync")
        .mockResolvedValue({
          ok: true,
          value: {
            scannedFilesCount: 0,
            isScanning: true,
            isWatcherReady: false,
            isWarmupComplete: false,
          },
        });
      const grep = vi.spyOn(FileFinder.prototype, "grepAsync");
      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const search = (query: string, wholeWordRegex = false) =>
        searchIndex.searchContents({
          query,
          limit: 500,
          caseSensitive: true,
          wholeWord: wholeWordRegex,
          useRegex: wholeWordRegex,
        });
      const runChecks = Effect.fn(function* () {
        const over = yield* search("overcap");
        expect(over.matches.filter((match) => match.path === "dense.ts")).toHaveLength(100);
        expect(over.matches).toHaveLength(101);
        expect(over.truncated).toBe(true);

        const exact = yield* search("exactcap");
        expect(exact.matches).toHaveLength(101);
        expect(exact.truncated).toBe(false);

        const whole = yield* search("wordcap", true);
        expect(whole.matches).toHaveLength(100);
        expect(whole.truncated).toBe(false);

        const ignored = yield* search("igncap");
        expect(ignored.matches.map((match) => match.path)).toEqual(["other.ts"]);
        expect(ignored.truncated).toBe(false);
      });

      yield* runChecks();
      expect(grep).not.toHaveBeenCalled();
      scanProgress.mockRestore();
      const finder = create.mock.results[0]?.value;
      if (!finder?.ok) return yield* Effect.die("Could not get the native content index");
      expect(yield* Effect.promise(() => finder.value.waitForIndexReady(15_000))).toEqual({
        ok: true,
        value: true,
      });
      yield* runChecks();
      expect(grep).toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const makeScore = (total: number): Score => ({
  total,
  baseScore: total,
  filenameBonus: 0,
  specialFilenameBonus: 0,
  frecencyBoost: 0,
  distancePenalty: 0,
  currentFilePenalty: 0,
  comboMatchBoost: 0,
  exactMatch: false,
  matchType: "fuzzy",
});

it.live(
  "ranks directories first with balanced quota and shallow-first empty query under directoriesFirst",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "harpia-search-dirs-first-",
      });

      yield* fileSystem.makeDirectory(path.join(cwd, "bidchex-frontend/src/components"), {
        recursive: true,
      });
      yield* fileSystem.makeDirectory(path.join(cwd, "bidchex-docs/guides"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cwd, "bidchex-backend/src"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "frontend-notes.txt"), "notes\n");
      yield* fileSystem.writeFileString(path.join(cwd, "README.md"), "root readme\n");
      yield* fileSystem.writeFileString(path.join(cwd, "bidchex-docs/frontend.md"), "doc\n");
      yield* fileSystem.writeFileString(
        path.join(cwd, "bidchex-frontend/src/components/app.tsx"),
        "export const App = () => null;\n",
      );
      yield* fileSystem.writeFileString(
        path.join(cwd, "bidchex-backend/src/main.ts"),
        "export {};\n",
      );

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "paths");

      // `@frontend` ranks `bidchex-frontend` first, followed by matching files.
      const frontend = yield* searchIndex.search(
        "frontend",
        10,
        undefined,
        false,
        "directoriesFirst",
      );
      const firstFileIndex = frontend.entries.findIndex((entry) => entry.kind === "file");
      expect(frontend.entries[0]).toEqual({ path: "bidchex-frontend", kind: "directory" });
      expect(firstFileIndex).toBeGreaterThan(0);
      expect(
        frontend.entries.slice(0, firstFileIndex).every((entry) => entry.kind === "directory"),
      ).toBe(true);
      expect(frontend.entries.slice(firstFileIndex).every((entry) => entry.kind === "file")).toBe(
        true,
      );
      expect(frontend.entries.map((entry) => entry.path)).toEqual(
        expect.arrayContaining([
          "bidchex-frontend",
          "frontend-notes.txt",
          "bidchex-docs/frontend.md",
        ]),
      );

      // Bare `@` ranks top-level directories shallowest-first, then files without starving files.
      const bare = yield* searchIndex.search("", 6, undefined, false, "directoriesFirst");
      const bareDirs = bare.entries.filter((entry) => entry.kind === "directory");
      const bareFiles = bare.entries.filter((entry) => entry.kind === "file");
      expect(bareDirs.map((entry) => entry.path)).toEqual([
        "bidchex-backend",
        "bidchex-docs",
        "bidchex-frontend",
      ]);
      expect(bareFiles.length).toBe(3);
      expect(bareFiles.slice(0, 2).map((entry) => entry.path)).toEqual([
        "frontend-notes.txt",
        "README.md",
      ]);
      expect(bare.truncated).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "backfills balanced quota, breaks exact score ties when scores align, and falls back when scores are empty",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "harpia-search-quota-scores-",
      });

      let dirItems: Array<{ relativePath: string; dirName: string; maxAccessFrecency: number }> =
        [];
      let dirScores: Score[] = [];
      let fileItems: Array<{ relativePath: string; fileName: string }> = [];
      let fileScores: Score[] = [];
      const mixedSearchAsync = vi.fn(async () => ({
        ok: true as const,
        value: {
          items: [
            {
              type: "file" as const,
              item: { relativePath: "frontend-notes.txt", fileName: "frontend-notes.txt" },
            },
            {
              type: "directory" as const,
              item: {
                relativePath: "bidchex-frontend/",
                dirName: "bidchex-frontend/",
                maxAccessFrecency: 0,
              },
            },
          ],
          scores: [makeScore(100), makeScore(90)],
          totalMatched: 2,
          totalFiles: 1,
          totalDirs: 1,
        },
      }));

      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        getScanProgressAsync: async () => ({
          ok: true as const,
          value: { isScanning: false, isWarmupComplete: true },
        }),
        watchAsync: async () => ({ ok: true as const, value: () => undefined }),
        directorySearchAsync: vi.fn(async (query: string) => ({
          ok: true as const,
          value: {
            items: query === "" ? [] : dirItems,
            scores: query === "" ? [] : dirScores,
            totalMatched: query === "" ? 0 : dirItems.length,
            totalDirs: query === "" ? 0 : dirItems.length,
          },
        })),
        fileSearchAsync: vi.fn(async () => ({
          ok: true as const,
          value: {
            items: fileItems,
            scores: fileScores,
            totalMatched: fileItems.length,
            totalFiles: fileItems.length,
          },
        })),
        mixedSearchAsync,
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "paths");

      // Default ordering (undefined and "relevance") preserves mixedSearch behavior.
      const defaultResult = yield* searchIndex.search("frontend", 10);
      expect(defaultResult.entries).toEqual([
        { path: "frontend-notes.txt", kind: "file" },
        { path: "bidchex-frontend", kind: "directory" },
      ]);
      const relevanceResult = yield* searchIndex.search(
        "frontend",
        10,
        undefined,
        false,
        "relevance",
      );
      expect(relevanceResult.entries).toEqual(defaultResult.entries);
      expect(mixedSearchAsync).toHaveBeenCalledTimes(2);

      // Score tie-breaking when scores.length === items.length favors shallower paths within equal scores.
      dirItems = [
        { relativePath: "a/b/frontend/", dirName: "frontend/", maxAccessFrecency: 0 },
        { relativePath: "frontend/", dirName: "frontend/", maxAccessFrecency: 0 },
        { relativePath: "x/frontend/", dirName: "frontend/", maxAccessFrecency: 0 },
      ];
      dirScores = [makeScore(100), makeScore(100), makeScore(80)];
      fileItems = [
        { relativePath: "deep/nested/frontend.ts", fileName: "frontend.ts" },
        { relativePath: "frontend.ts", fileName: "frontend.ts" },
      ];
      fileScores = [makeScore(95), makeScore(95)];
      const tied = yield* searchIndex.search("frontend", 6, undefined, false, "directoriesFirst");
      expect(tied.entries.map((entry) => entry.path)).toEqual([
        "frontend",
        "a/b/frontend",
        "x/frontend",
        "frontend.ts",
        "deep/nested/frontend.ts",
      ]);

      // When scores are empty (fff-node patch skips scores for >200 items), fall back to item order.
      dirScores = [];
      fileScores = [];
      const noScores = yield* searchIndex.search(
        "frontend",
        6,
        undefined,
        false,
        "directoriesFirst",
      );
      expect(noScores.entries.map((entry) => entry.path)).toEqual([
        "a/b/frontend",
        "frontend",
        "x/frontend",
        "deep/nested/frontend.ts",
        "frontend.ts",
      ]);

      // Quota backfill: only directories match -> fills up to limit.
      dirItems = Array.from({ length: 5 }, (_, index) => ({
        relativePath: `dir-${index}/`,
        dirName: `dir-${index}/`,
        maxAccessFrecency: 0,
      }));
      fileItems = [];
      const dirsOnly = yield* searchIndex.search("dir", 4, undefined, false, "directoriesFirst");
      expect(dirsOnly.entries).toHaveLength(4);
      expect(dirsOnly.entries.every((entry) => entry.kind === "directory")).toBe(true);
      expect(dirsOnly.truncated).toBe(true);

      // Quota backfill: only files match -> fills up to limit.
      dirItems = [];
      fileItems = Array.from({ length: 5 }, (_, index) => ({
        relativePath: `file-${index}.ts`,
        fileName: `file-${index}.ts`,
      }));
      const filesOnly = yield* searchIndex.search("file", 4, undefined, false, "directoriesFirst");
      expect(filesOnly.entries).toHaveLength(4);
      expect(filesOnly.entries.every((entry) => entry.kind === "file")).toBe(true);
      expect(filesOnly.truncated).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("filters nested .git/info/exclude entries in a non-git multi-root workspace", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "harpia-search-multiroot-ignore-",
    });

    const repoA = path.join(cwd, "repo-a");
    const repoB = path.join(cwd, "group", "repo-b");
    yield* fileSystem.makeDirectory(repoA, { recursive: true });
    yield* fileSystem.makeDirectory(repoB, { recursive: true });
    yield* vcsProcess.run({
      operation: "test.gitInit",
      command: "git",
      args: ["init"],
      cwd: repoA,
    });
    yield* vcsProcess.run({
      operation: "test.gitInit",
      command: "git",
      args: ["init"],
      cwd: repoB,
    });

    yield* fileSystem.writeFileString(
      path.join(repoA, ".git/info/exclude"),
      "local-secret.txt\nprivate-dir/\n",
    );
    yield* fileSystem.writeFileString(path.join(repoB, ".git/info/exclude"), "nested-secret.txt\n");
    yield* fileSystem.writeFileString(path.join(repoA, "local-secret.txt"), "secret\n");
    yield* fileSystem.makeDirectory(path.join(repoA, "private-dir"));
    yield* fileSystem.writeFileString(path.join(repoA, "private-dir/hidden.ts"), "secret\n");
    yield* fileSystem.writeFileString(path.join(repoA, "visible.ts"), "ok\n");
    yield* fileSystem.writeFileString(path.join(repoB, "nested-secret.txt"), "secret\n");
    yield* fileSystem.writeFileString(path.join(repoB, "visible-b.ts"), "ok\n");

    expect((yield* WorkspaceSearchIndex.discoverNestedGitRepos(path, cwd)).toSorted()).toEqual([
      "group/repo-b",
      "repo-a",
    ]);

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "paths");
    const result = yield* searchIndex.search("secret", 20, undefined, false, "directoriesFirst");
    expect(result.entries).toEqual([]);

    const visible = yield* searchIndex.search("visible", 20, undefined, false, "directoriesFirst");
    expect(visible.entries.map((entry) => entry.path).toSorted()).toEqual([
      "group/repo-b/visible-b.ts",
      "repo-a/visible.ts",
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("backs off unwatched symlink scans exponentially and resets on watch recovery", () =>
  Effect.gen(function* () {
    expect(WorkspaceSearchIndex.unwatchedSymlinkScanTtlMs(0)).toBe(5_000);
    expect(WorkspaceSearchIndex.unwatchedSymlinkScanTtlMs(1)).toBe(5_000);
    expect(WorkspaceSearchIndex.unwatchedSymlinkScanTtlMs(2)).toBe(10_000);
    expect(WorkspaceSearchIndex.unwatchedSymlinkScanTtlMs(3)).toBe(20_000);
    expect(WorkspaceSearchIndex.unwatchedSymlinkScanTtlMs(4)).toBe(40_000);
    expect(WorkspaceSearchIndex.unwatchedSymlinkScanTtlMs(5)).toBe(60_000);
    expect(WorkspaceSearchIndex.unwatchedSymlinkScanTtlMs(6)).toBe(60_000);

    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "harpia-search-watch-backoff-",
    });
    let watchAttempts = 0;
    const watchAsync = vi.fn(async () => {
      watchAttempts += 1;
      if (watchAttempts <= 2) {
        return { ok: false as const, error: "watcher unavailable" };
      }
      return { ok: true as const, value: () => undefined };
    });
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
      getScanProgressAsync: async () => ({
        ok: true as const,
        value: { isScanning: false, isWarmupComplete: true },
      }),
      watchAsync,
      directorySearchAsync: vi.fn(async () => ({
        ok: true as const,
        value: { items: [], scores: [], totalMatched: 0, totalDirs: 0 },
      })),
      mixedSearchAsync: vi.fn(async () => ({
        ok: true as const,
        value: { items: [], scores: [], totalMatched: 0, totalFiles: 0, totalDirs: 0 },
      })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "paths");
    // 1st search fails watch -> 5s TTL.
    yield* searchIndex.search("a", 5);
    expect(watchAsync).toHaveBeenCalledTimes(1);

    // At +4s still cached (no retry yet).
    yield* TestClock.adjust("4 seconds");
    yield* searchIndex.search("a", 5);
    expect(watchAsync).toHaveBeenCalledTimes(1);

    // At +5s expires -> 2nd watch attempt fails -> 10s TTL.
    yield* TestClock.adjust("1 seconds");
    yield* searchIndex.search("a", 5);
    expect(watchAsync).toHaveBeenCalledTimes(2);

    // At +9s after 2nd failure still cached (10s backoff).
    yield* TestClock.adjust("9 seconds");
    yield* searchIndex.search("a", 5);
    expect(watchAsync).toHaveBeenCalledTimes(2);

    // At +10s after 2nd failure -> 3rd attempt succeeds and stops retrying.
    yield* TestClock.adjust("1 seconds");
    yield* searchIndex.search("a", 5);
    expect(watchAsync).toHaveBeenCalledTimes(3);

    yield* TestClock.adjust("2 minutes");
    yield* searchIndex.search("a", 5);
    expect(watchAsync).toHaveBeenCalledTimes(3);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("coalesces bursty onWatchBatch symlink invalidations into one rescan", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "harpia-search-watch-coalesce-",
    });
    let capturedBatchCallback: ((events: ReadonlyArray<WatchEvent>) => void) | undefined;
    let symlinkScanCalls = 0;

    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
      getScanProgressAsync: async () => ({
        ok: true as const,
        value: { isScanning: false, isWarmupComplete: true },
      }),
      watchAsync: vi.fn(async (callback: (events: ReadonlyArray<WatchEvent>) => void) => {
        capturedBatchCallback = callback;
        return { ok: true as const, value: () => undefined };
      }),
      directorySearchAsync: vi.fn(async () => {
        symlinkScanCalls += 1;
        return {
          ok: true as const,
          value: { items: [], scores: [], totalMatched: 0, totalDirs: 0 },
        };
      }),
      mixedSearchAsync: vi.fn(async () => ({
        ok: true as const,
        value: { items: [], scores: [], totalMatched: 0, totalFiles: 0, totalDirs: 0 },
      })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "paths");
    yield* searchIndex.search("a", 5);
    expect(symlinkScanCalls).toBe(1);
    expect(capturedBatchCallback).toBeDefined();

    // Emit a burst of create events; searches during the coalesce window must not trigger rescans.
    for (let index = 0; index < 10; index += 1) {
      capturedBatchCallback!([{ kind: "created", path: `${cwd}/file-${index}.ts` }]);
    }
    yield* TestClock.adjust("100 millis");
    yield* searchIndex.search("a", 5);
    expect(symlinkScanCalls).toBe(1);

    // Another batch mid-window extends the coalesce window.
    capturedBatchCallback!([{ kind: "created", path: `${cwd}/file-late.ts` }]);
    yield* TestClock.adjust("200 millis");
    yield* searchIndex.search("a", 5);
    expect(symlinkScanCalls).toBe(1);

    // After the coalesce window settles, one rescan runs.
    yield* TestClock.adjust("250 millis");
    yield* searchIndex.search("a", 5);
    expect(symlinkScanCalls).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("enforces per-variant idle TTLs and 16-finder LRU eviction order", () =>
  Effect.gen(function* () {
    expect(WorkspaceSearchIndex.workspaceSearchIndexIdleTtl("paths")).toBe("15 minutes");
    expect(WorkspaceSearchIndex.workspaceSearchIndexIdleTtl("content")).toBe("3 minutes");
    expect(WorkspaceSearchIndex.workspaceSearchIndexIdleTtlMs("paths")).toBe(15 * 60 * 1_000);
    expect(WorkspaceSearchIndex.workspaceSearchIndexIdleTtlMs("content")).toBe(3 * 60 * 1_000);
    expect(WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_MAX_ACTIVE).toBe(16);

    const invalidated: string[] = [];
    const lru = WorkspaceSearchIndex.createWorkspaceSearchIndexLru({
      invalidate: (key) =>
        Effect.sync(() => {
          invalidated.push(key);
        }),
    });

    const contentKey = WorkspaceSearchIndex.workspaceSearchIndexKey("/ws/0", "content");
    const pathsKey = WorkspaceSearchIndex.workspaceSearchIndexKey("/ws/0", "paths");
    yield* lru.touch(contentKey, 0);
    yield* lru.touch(pathsKey, 0);

    // At 3 minutes, content expires while paths stays active.
    const atThreeMin = 3 * 60 * 1_000;
    expect(lru.isIdleExpired(contentKey, atThreeMin)).toBe(true);
    expect(lru.isIdleExpired(pathsKey, atThreeMin)).toBe(false);
    expect(yield* lru.sweepExpired(atThreeMin)).toEqual([contentKey]);
    expect(invalidated).toEqual([contentKey]);

    // Fill to 16 active finders, touch the oldest to promote it, then add a 17th.
    const baseTime = atThreeMin + 1_000;
    const keys = [pathsKey];
    for (let index = 1; index < 16; index += 1) {
      const key = WorkspaceSearchIndex.workspaceSearchIndexKey(`/ws/${index}`, "paths");
      keys.push(key);
      yield* lru.touch(key, baseTime + index);
    }
    expect(lru.keys()).toHaveLength(16);

    // Promote pathsKey (/ws/0) so /ws/1 becomes the oldest.
    yield* lru.touch(pathsKey, baseTime + 20);
    const seventeenthKey = WorkspaceSearchIndex.workspaceSearchIndexKey("/ws/16", "paths");
    const evicted = yield* lru.touch(seventeenthKey, baseTime + 21);
    expect(evicted).toEqual([keys[1]]);
    expect(lru.keys()).toHaveLength(16);
    expect(lru.keys()).toContain(pathsKey);
    expect(lru.keys()).toContain(seventeenthKey);
    expect(lru.keys()).not.toContain(keys[1]);
  }),
);
