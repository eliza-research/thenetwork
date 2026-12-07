import { describe, expect, test } from "vitest";
import { threadUpdateRequested } from "../service/thread-updates.ts";

// spec/notificationAcknowledgement.md: a signed `updates` reply reads a
// bounded page in the member's current text thread. The same direct request
// naming that page with a definite article is still that reply, like
// "show the tags" for the member's own tag list.
describe("thread updates request with a definite article", () => {
  test("reads a definite-article updates request as the member's own page", () => {
    for (const text of [
      "updates",
      "Updates",
      "the updates",
      "show the updates",
      "list the updates",
      "Show the updates.",
      "show the updates?",
      "show me the updates",
      "show me my updates",
      "my updates",
    ]) {
      expect(threadUpdateRequested(text), text).toBe(true);
    }
  });

  test("keeps another person's, quoted, and conditional forms unread", () => {
    for (const text of [
      "show their updates",
      "show me her updates",
      "show the update",
      "show the updates tomorrow",
      "she said show the updates",
      "show the updates if there are any",
      "\"show the updates\"",
      "any updates",
    ]) {
      expect(threadUpdateRequested(text), text).toBe(false);
    }
  });
});
