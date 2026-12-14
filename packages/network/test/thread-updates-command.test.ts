import { describe, expect, test } from "vitest";
import { threadUpdateRequested } from "../service/thread-updates.ts";

describe("threadUpdateRequested typed variants", () => {
  test("punctuation and courtesy words read like the bare command", () => {
    for (const text of ["updates", "Updates", "updates.", "Updates!", "please updates", "updates please", "thanks, updates"]) {
      expect(threadUpdateRequested(text), text).toBe(true);
    }
  });

  test("other sentences are still not the command", () => {
    for (const text of ["update", "updates on my meeting", "any updates?", "please update me"]) {
      expect(threadUpdateRequested(text), text).toBe(false);
    }
  });
});
