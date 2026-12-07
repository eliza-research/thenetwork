import { describe, expect, test } from "vitest";
import { threadUpdateRequested } from "../service/thread-updates.ts";

// spec/notificationAcknowledgement.md: a signed `updates` reply reads a
// bounded page in the member's current text thread, and the reply text can
// ask the person to reply `updates` again when more are available. The same
// direct command with a polite frame is still that reply.
describe("thread updates reply with a polite frame", () => {
  test("reads a direct updates command with please or thanks around it", () => {
    for (const text of [
      "updates",
      "Updates",
      "updates.",
      "updates please",
      "updates, please",
      "please updates",
      "updates thanks",
      "updates, thank you",
      "thank you, updates",
      "updates thank you so much",
      "please updates please.",
      "pls updates",
      "updates pls",
      "updates thx",
    ]) {
      expect(threadUpdateRequested(text), text).toBe(true);
    }
  });

  test("keeps quoted, conditional, and question forms unread", () => {
    for (const text of [
      "she said updates please",
      "updates please tomorrow",
      "updates please?",
      "any updates please",
      "no updates please",
      "if there are updates please",
      "update please",
    ]) {
      expect(threadUpdateRequested(text), text).toBe(false);
    }
  });
});
