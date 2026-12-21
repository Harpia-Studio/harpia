import { expect } from "e2e";

import { test, WEB } from "./harpia.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ harpia, app, screen }) => {
    const project = await harpia.project("demo");
    const thread = await harpia.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await harpia.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
