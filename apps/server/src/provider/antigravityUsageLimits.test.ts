import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@harpia/shared/HostProcess";

import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const USER_HOME = "/harpia-test-user-home";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      "instance-token",
    );
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  return yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: [
            `[ "$1 $2" = "usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reads the CLI's own sign-in from the user's home without a profile token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          signedIn: false,
          script: [
            `[ "$HOME" = ${USER_HOME} ] || { echo 'Error: Please sign in to view account usage.' >&2; exit 1; }`,
            `if [ "$1 $2" = "login --status" ]; then echo 'Signed in as person@x.com (Google OAuth).'; exit 0; fi`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
        expect(yield* usage.accountEmail).toBe("person@x.com");
        yield* usage.clear;
        expect(yield* usage.accountEmail).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const usage = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        const limits = yield* usage.probe;
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Session"],
          ["gemini-weekly", "Weekly"],
          ["3p-5h", "Claude and GPT session"],
          ["3p-weekly", "Claude and GPT weekly"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a runtime older than 1.5.22",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "the token file's account",
        token: JSON.stringify({ token: { access_token: "a" }, id_token_email: " person@x.com " }),
        expected: "person@x.com",
      },
      {
        name: "nothing for an API key",
        authMethod: "gemini-api-key" as const,
        token: JSON.stringify({ id_token_email: "person@x.com" }),
        expected: undefined,
      },
      { name: "nothing without a token file", token: undefined, expected: undefined },
      { name: "nothing for malformed JSON", token: "{", expected: undefined },
      {
        name: "nothing for an empty email",
        token: JSON.stringify({ id_token_email: "" }),
        expected: undefined,
      },
    ])("reports $name as the account email", ({ token, authMethod, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-agy-email-" });
        if (token !== undefined) {
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
            token,
          );
        }
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: authMethod ?? "oauth-personal",
          environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
          executable: Effect.die("not spawned"),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "parses bucket model IDs, AI/reset credits, monthly windows, and extended overage/payg/shared buckets",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const payload = {
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [
                      {
                        id: "gemini-5h",
                        name: "Five Hour Limit Remaining",
                        window: "5h",
                        remaining_fraction: 0.75,
                        reset_time: "2026-12-02T20:37:12Z",
                        model_ids: [" gemini-3.8-flash-high ", "gemini-3.8-flash-high", ""],
                        models: ["gemini-3.7-flash-high"],
                      },
                      {
                        id: "gemini-monthly",
                        name: "Monthly Limit Remaining",
                        window: "monthly",
                        remaining_fraction: 0.5,
                        reset_time: "2027-01-01T00:00:00Z",
                      },
                    ],
                  },
                ],
                overage: {
                  id: "overage-pool",
                  name: "Overage Budget",
                  window: "overage",
                  remaining_fraction: 0.8,
                },
                payg: {
                  id: "payg-monthly",
                  name: "Pay-as-you-go",
                  window: "monthly",
                  remaining_fraction: 0.9,
                },
                shared_quota: {
                  id: "shared-pool",
                  name: "Team Shared Pool",
                  remaining_fraction: 0.25,
                },
                credits: {
                  available: 3,
                  next_expires_at: "2026-12-31T23:59:59Z",
                  next_credit_id: " credit-123 ",
                },
              },
            },
          };
          const usage = yield* probeWith({
            script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
          });
          const limits = yield* usage.probe;
          expect(limits.unavailable).toBeUndefined();
          expect(limits.resetCredits).toEqual({
            availableCount: 3,
            nextExpiresAt: "2026-12-31T23:59:59.000Z",
            nextCreditId: "credit-123",
          });
          const byId = new Map(limits.windows.map((w) => [w.id, w]));
          expect(byId.get("gemini-5h")?.modelIds).toEqual([
            "gemini-3.8-flash-high",
            "gemini-3.7-flash-high",
          ]);
          expect(byId.get("gemini-monthly")).toMatchObject({
            kind: "monthly",
            label: "Monthly",
            usedPercent: 50,
          });
          expect(byId.get("overage-pool")).toMatchObject({
            kind: "other",
            label: "Overage Budget",
            usedPercent: expect.closeTo(20, 2),
          });
          expect(byId.get("payg-monthly")).toMatchObject({
            kind: "monthly",
            label: "Antigravity monthly",
            usedPercent: expect.closeTo(10, 2),
          });
          expect(byId.get("shared-pool")).toMatchObject({
            kind: "other",
            label: "Team Shared Pool",
            usedPercent: 75,
          });
        }).pipe(Effect.scoped),
    );

    it.effect("prefers reset_credits when present and ignores non-integer credit counts", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const withResetCredits = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              ...USAGE_OUTPUT.command.data,
              reset_credits: {
                available_count: 2,
                next_expires_at: "2026-12-20T00:00:00Z",
                next_credit_id: "rc-1",
              },
              credits: { available: 99 },
            },
          },
        };
        const usage1 = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(withResetCredits))}`,
        });
        expect((yield* usage1.probe).resetCredits).toEqual({
          availableCount: 2,
          nextExpiresAt: "2026-12-20T00:00:00.000Z",
          nextCreditId: "rc-1",
        });

        const withInvalidCredits = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              ...USAGE_OUTPUT.command.data,
              credits: { available: 1.5 },
            },
          },
        };
        const usage2 = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(withInvalidCredits))}`,
        });
        expect((yield* usage2.probe).resetCredits).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("accepts JSON null values in optional usage fields without failing", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const withNullFields = {
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.5,
                      reset_time: "2026-12-02T20:37:12Z",
                      model_ids: null,
                      models: null,
                    },
                  ],
                },
              ],
              credits: {
                available: null,
                remaining: 4,
                next_expires_at: null,
                next_credit_id: null,
              },
              reset_credits: null,
              overage: null,
              payg: null,
              shared_quota: null,
            },
          },
        };
        const usage1 = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(withNullFields))}`,
        });
        const limits1 = yield* usage1.probe;
        expect(limits1.unavailable).toBeUndefined();
        expect(limits1.windows).toHaveLength(1);
        expect(limits1.windows[0]?.modelIds).toBeUndefined();
        expect(limits1.resetCredits).toEqual({ availableCount: 4 });

        const withAllNullCredits = {
          ...withNullFields,
          command: {
            ...withNullFields.command,
            data: {
              ...withNullFields.command.data,
              credits: null,
              reset_credits: {
                available_count: null,
                next_expires_at: null,
                next_credit_id: null,
              },
            },
          },
        };
        const usage2 = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(withAllNullCredits))}`,
        });
        const limits2 = yield* usage2.probe;
        expect(limits2.unavailable).toBeUndefined();
        expect(limits2.windows).toHaveLength(1);
        expect(limits2.resetCredits).toBeUndefined();
      }).pipe(Effect.scoped),
    );
  });
});
