import { assert, describe, it } from "@effect/vitest";

import { mergeLegacyLocalStorage } from "./legacyLocalStorageMerge.ts";

const memoryStorage = (initial: Record<string, string> = {}) => {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
};

const stash = (...ids: string[]) =>
  JSON.stringify({
    version: 2,
    state: { entries: ids.map((id) => ({ id, prompt: `prompt ${id}` })) },
  });

const drafts = (version: number, threadKey: string, prompt: string) =>
  JSON.stringify({
    version,
    state: {
      draftsByThreadKey: { [threadKey]: { prompt } },
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    },
  });

describe("mergeLegacyLocalStorage", () => {
  it("copies V1 keys into an empty profile, except the per-install client id", () => {
    const storage = memoryStorage();
    mergeLegacyLocalStorage(storage, {
      "harpia:theme": "dark",
      "harpia:prompt-stash:v2": stash("a"),
      "harpia.backgroundActivity.clientId": "v1-client",
    });
    assert.equal(storage.getItem("harpia:theme"), "dark");
    assert.equal(storage.getItem("harpia:prompt-stash:v2"), stash("a"));
    assert.equal(storage.getItem("harpia.backgroundActivity.clientId"), null);
  });

  it("keeps V2 values for plain keys", () => {
    const storage = memoryStorage({ "harpia:theme": "light" });
    mergeLegacyLocalStorage(storage, { "harpia:theme": "dark" });
    assert.equal(storage.getItem("harpia:theme"), "light");
  });

  it("adds V1 drafts for other threads and keeps V2's draft for the same thread", () => {
    const storage = memoryStorage({
      "harpia:composer-drafts:v1": drafts(9, "env:shared", "v2 text"),
    });
    const legacy = JSON.parse(drafts(9, "env:shared", "v1 text"));
    legacy.state.draftsByThreadKey["env:old"] = { prompt: "v1 only" };
    mergeLegacyLocalStorage(storage, { "harpia:composer-drafts:v1": JSON.stringify(legacy) });
    const merged = JSON.parse(storage.getItem("harpia:composer-drafts:v1")!);
    assert.equal(merged.state.draftsByThreadKey["env:shared"].prompt, "v2 text");
    assert.equal(merged.state.draftsByThreadKey["env:old"].prompt, "v1 only");
  });

  it("leaves V2 drafts alone when the stored shapes differ in version", () => {
    const current = drafts(10, "env:a", "v2");
    const storage = memoryStorage({ "harpia:composer-drafts:v1": current });
    mergeLegacyLocalStorage(storage, { "harpia:composer-drafts:v1": drafts(9, "env:b", "v1") });
    assert.equal(storage.getItem("harpia:composer-drafts:v1"), current);
  });
});
