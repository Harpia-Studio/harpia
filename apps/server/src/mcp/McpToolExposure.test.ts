import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpToolExposure from "./McpToolExposure.ts";

function makeTool(
  name: string,
  description: string,
  properties: Record<string, unknown> = { id: { type: "string" } },
  enabled = true,
): McpToolExposure.SearchableTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties },
    isEnabled: () => enabled,
  };
}

describe("McpToolExposure", () => {
  it.effect("returns live enabled categories on empty or catalog queries", () =>
    Effect.gen(function* () {
      const tools = [
        makeTool("linear_list_issues", "Search and filter Linear issues."),
        makeTool("linear_create_issue", "Create a new Linear issue."),
        makeTool("preview_open", "Open a browser preview tab."),
        makeTool("device_list", "List iOS simulators and Android emulators.", {}, false),
      ];
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.void,
      );

      const catalog = yield* exposure.search("sess-1", "", { mode: "deferred-proxy" });
      expect(catalog.tools).toEqual([]);
      expect(catalog.categories).toEqual([
        { category: "linear", count: 2, sample: ["linear_list_issues", "linear_create_issue"] },
        { category: "browser", count: 1, sample: ["preview_open"] },
      ]);
    }),
  );

  it.effect(
    "never silently truncates large toolkits — packs detailed schemas plus compact moreMatches",
    () =>
      Effect.gen(function* () {
        const linearTools = Array.from({ length: 28 }, (_, i) =>
          makeTool(
            `linear_action_${i + 1}`,
            `Perform Linear operation number ${i + 1} on workspace resources.`,
            { id: { type: "string" }, teamKey: { type: "string" }, payload: { type: "string" } },
          ),
        );
        const exposure = McpToolExposure.make(
          () => linearTools,
          () => Effect.void,
        );

        const result = yield* exposure.search("sess-2", "linear", { mode: "deferred-proxy" });
        expect(result.tools.length).toBeGreaterThan(0);
        expect(result.tools.length).toBeLessThanOrEqual(8);
        expect(result.tools[0]?.inputSchema).toBeDefined();
        const totalVisible = result.tools.length + (result.moreMatches?.length ?? 0);
        expect(totalVisible).toBe(28);
        expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(8_000);
      }),
  );

  it.effect("fetches exact schemas on demand via names (Apify fetch-details pattern)", () =>
    Effect.gen(function* () {
      const tools = [
        makeTool("linear_create_issue", "Create Linear issue.", { title: { type: "string" } }),
        makeTool("linear_update_issue", "Update Linear issue.", { stateName: { type: "string" } }),
        makeTool("preview_open", "Open browser."),
      ];
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.void,
      );

      const result = yield* exposure.search("sess-3", "", {
        mode: "deferred-proxy",
        names: ["linear_update_issue", "linear_create_issue"],
      });
      expect(result.tools.map((t) => t.name)).toEqual([
        "linear_update_issue",
        "linear_create_issue",
      ]);
      expect(result.tools[0]?.inputSchema).toEqual({
        type: "object",
        properties: { stateName: { type: "string" } },
      });
      expect(result.moreMatches).toBeUndefined();
    }),
  );

  it.effect("ranks by BM25, stemming, synonyms, and category filters", () =>
    Effect.gen(function* () {
      const tools = [
        makeTool("schedule_task", "Create a recurring cron job or one-shot timer."),
        makeTool("device_screenshot", "Capture screenshot of a mobile simulator."),
        makeTool("linear_list_cycles", "List Linear cycles for a team."),
        makeTool("pull_request_merge", "Merge an approved pull request."),
      ];
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.void,
      );

      const remind = yield* exposure.search("sess-4", "set a reminder for tomorrow", {
        mode: "deferred-proxy",
      });
      expect(remind.tools[0]?.name).toBe("schedule_task");

      const sprint = yield* exposure.search("sess-4", "sprint", {
        mode: "deferred-proxy",
        category: "linear",
      });
      expect(sprint.tools.map((t) => t.name)).toEqual(["linear_list_cycles"]);
    }),
  );

  it.effect(
    "enforces strict 8KB cap even with 12 heavy/duplicate names and reserves room for moreMatches",
    () =>
      Effect.gen(function* () {
        const heavyProperties = Object.fromEntries(
          Array.from({ length: 24 }, (_, idx) => [
            `field_${idx}`,
            { type: "string", description: `Long schema description payload ${"x".repeat(45)}` },
          ]),
        );
        const tools = Array.from({ length: 15 }, (_, i) =>
          makeTool(
            `linear_heavy_${i + 1}`,
            `Perform heavy Linear mutation number ${i + 1} (e.g. batch updates).`,
            heavyProperties,
          ),
        );
        const exposure = McpToolExposure.make(
          () => tools,
          () => Effect.void,
        );

        const byNames = yield* exposure.search("sess-5", "", {
          mode: "deferred-proxy",
          names: [
            "linear_heavy_1",
            "linear_heavy_1",
            "linear_heavy_2",
            "linear_heavy_3",
            "linear_heavy_4",
            "linear_heavy_5",
            "linear_heavy_6",
            "linear_heavy_7",
            "linear_heavy_8",
            "linear_heavy_9",
            "linear_heavy_10",
            "linear_heavy_11",
            "linear_heavy_12",
          ],
        });
        expect(Buffer.byteLength(JSON.stringify(byNames), "utf8")).toBeLessThanOrEqual(8_000);
        // Deduplicated: linear_heavy_1 appears once.
        const allReturned = [
          ...byNames.tools.map((t) => t.name),
          ...(byNames.moreMatches?.map((m) => m.name) ?? []),
        ];
        expect(new Set(allReturned).size).toBe(allReturned.length);
        // Overflow names are preserved in moreMatches rather than silently dropped.
        expect(byNames.moreMatches?.length ?? 0).toBeGreaterThan(0);

        const byCategory = yield* exposure.search("sess-5", "*", {
          mode: "deferred-proxy",
          category: "linear",
        });
        expect(Buffer.byteLength(JSON.stringify(byCategory), "utf8")).toBeLessThanOrEqual(8_000);
        expect(byCategory.tools.length).toBeGreaterThan(0);
        expect(byCategory.moreMatches?.length ?? 0).toBeGreaterThan(0);
        // "e.g." does not prematurely split shortDescription.
        expect(byCategory.moreMatches?.[0]?.description).toContain("e.g.");
      }),
  );

  it.effect("matches camelCase, Portuguese diacritics, stop words, and morphological stems", () =>
    Effect.gen(function* () {
      const tools = [
        makeTool("linear_create_issue", "Create a new Linear issue with dueDate and teamKey.", {
          dueDate: { type: "string" },
          teamKey: { type: "string" },
        }),
        makeTool("linear_create_comment", "Post a comment on a Linear issue."),
        makeTool("linear_delete_issue", "Permanently delete a Linear issue."),
        makeTool("linear_archive_issue", "Archive a Linear issue."),
        makeTool("pull_request_merge", "Merge a pull request."),
        makeTool("linear_list_projects", "List Linear projects in the workspace."),
      ];
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.void,
      );

      const camel = yield* exposure.search("sess-6", "dueDate", { mode: "deferred-proxy" });
      expect(camel.tools[0]?.name).toBe("linear_create_issue");

      const ptAccent = yield* exposure.search("sess-6", "comentário", {
        mode: "deferred-proxy",
      });
      expect(ptAccent.tools[0]?.name).toBe("linear_create_comment");

      const deleting = yield* exposure.search("sess-6", "deleting issues", {
        mode: "deferred-proxy",
      });
      expect(deleting.tools[0]?.name).toBe("linear_delete_issue");

      const archiving = yield* exposure.search("sess-6", "archiving", {
        mode: "deferred-proxy",
      });
      expect(archiving.tools[0]?.name).toBe("linear_archive_issue");

      const merging = yield* exposure.search("sess-6", "merging pull request", {
        mode: "deferred-proxy",
      });
      expect(merging.tools[0]?.name).toBe("pull_request_merge");

      const stopWords = yield* exposure.search("sess-6", "projetos no linear", {
        mode: "deferred-proxy",
      });
      expect(stopWords.tools[0]?.name).toBe("linear_list_projects");
    }),
  );

  it.effect(
    "in deferred mode honors up to 12 names and emits list_changed only when newly exposed",
    () =>
      Effect.gen(function* () {
        let notifications = 0;
        const tools = Array.from({ length: 12 }, (_, i) =>
          makeTool(`linear_t_${i + 1}`, `Linear tool ${i + 1}.`),
        );
        const exposure = McpToolExposure.make(
          () => tools,
          () =>
            Effect.sync(() => {
              notifications += 1;
            }),
        );
        const names = tools.map((t) => t.name);
        const first = yield* exposure.search("sess-7", "", { mode: "deferred", names });
        expect(first.tools.length).toBe(12);
        expect(notifications).toBe(1);
        for (const name of names) {
          expect(exposure.isListed("sess-7", name, "deferred")).toBe(true);
        }

        // Repeating the same search should not emit a redundant list_changed notification.
        yield* exposure.search("sess-7", "", { mode: "deferred", names });
        expect(notifications).toBe(1);
      }),
  );
});
