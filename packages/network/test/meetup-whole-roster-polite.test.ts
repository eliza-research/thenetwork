import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("whole-roster met reply with a polite tail", () => {
  test("reads a direct whole-group reply that ends with thanks", () => {
    for (const text of [
      "found everyone",
      "found everyone, thanks!",
      "we found everyone thank you",
      "all here together, thank you so much.",
      "we're all here together thanks",
      "we all found each other, thanks",
      "found everyone, thx",
      "we all found each other pls",
    ]) {
      expect(parseArrivalText(text), text).toMatchObject({ state: "met", wholeRosterMet: true });
    }
  });

  test("keeps quoted, conditional, and question forms partial", () => {
    for (const text of [
      "she said found everyone, thanks",
      "found everyone thanks tomorrow",
      "found everyone, thanks?",
      "if we found everyone, thanks",
      "found them, thanks",
    ]) {
      const parsed = parseArrivalText(text);
      expect(parsed?.state === "met" && parsed.wholeRosterMet, text).toBe(false);
    }
  });
});
