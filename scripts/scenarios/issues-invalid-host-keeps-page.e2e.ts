import { expect } from "e2e";

import { test, WEB } from "./harpia.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ harpia, app, browser }) => {
  await harpia.project("demo");
  await harpia.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
