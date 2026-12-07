import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("whole-roster met reply with a thanks head", () => {
  test("reads a direct whole-group reply that starts with thanks", () => {
    for (const text of [
      "thanks, found everyone",
      "thank you, we're all here together",
      "thanks, we all found each other",
      "thanks, found everyone!",
      "thank you so much, found everyone",
      "thanks, we found everyone",
      "thank you very much, all here together",
      "thanks a lot, found everyone",
      "please, found everyone",
      "thx, found everyone",
      "ty, found everyone",
      "thanks found everyone",
      "found everyone, thanks",
      "found everyone, thanks so much",
    ]) {
      expect(parseArrivalText(text), text).toMatchObject({ state: "met", wholeRosterMet: true });
    }
  });

  test("keeps quoted, conditional, question, and partial forms partial", () => {
    for (const text of [
      "she said thanks, found everyone",
      "thanks, found everyone tomorrow",
      "thanks, found them",
      "thanks, found each other",
      "if we found everyone, thanks",
      "thanks, found everyone?",
      "thanks, we're all here together tomorrow",
    ]) {
      const parsed = parseArrivalText(text);
      expect(parsed?.state === "met" && parsed.wholeRosterMet, text).toBe(false);
    }
  });
});
