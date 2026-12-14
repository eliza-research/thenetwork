import { describe, expect, it } from "vitest";
import { threadUpdateRequested } from "../service/thread-updates.ts";

describe("thread update command forms", () => {
  it("reads punctuation and courtesy around the rendered command", () => {
    for (const text of ["updates", "Updates.", "updates!", "updates?", "updates please", "Please updates.", "  UPDATES  "]) {
      expect(threadUpdateRequested(text), text).toBe(true);
    }
  });

  it("refuses other words around the command", () => {
    for (const text of ["update", "updates now", "my updates", "updates please please", "any updates", "updates.."]) {
      expect(threadUpdateRequested(text), text).toBe(false);
    }
  });
});
