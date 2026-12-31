import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { MessageId, type OrchestrationV2LatestVisibleMessageSummary } from "@harpia/contracts";

import { formatThreadMessagePreview } from "./threadPreview";

const msg = (
  text: string,
  role: OrchestrationV2LatestVisibleMessageSummary["role"] = "assistant",
): OrchestrationV2LatestVisibleMessageSummary => ({
  id: MessageId.make("msg-1"),
  role,
  text,
  updatedAt: DateTime.makeUnsafe("2026-12-31T12:00:00.000Z"),
});

describe("formatThreadMessagePreview", () => {
  it("strips markdown formatting and collapses whitespace into a readable summary", () => {
    const preview = formatThreadMessagePreview(
      msg(
        "## Summary\n\n- Fixed **auth token** refresh in [client.ts](file:///client.ts)\n- Ran `vp test` cleanly",
      ),
    );
    expect(preview).toBe("Summary Fixed auth token refresh in client.ts Ran vp test cleanly");
  });

  it("ignores non-assistant messages and empty strings", () => {
    expect(formatThreadMessagePreview(msg("Please fix this", "user"))).toBeNull();
    expect(formatThreadMessagePreview(msg("   \n  ", "assistant"))).toBeNull();
    expect(formatThreadMessagePreview(null)).toBeNull();
  });

  it("truncates long replies cleanly with an ellipsis", () => {
    const preview = formatThreadMessagePreview(msg("a".repeat(200)), 40);
    expect(preview?.length).toBe(40);
    expect(preview?.endsWith("…")).toBe(true);
  });
});
