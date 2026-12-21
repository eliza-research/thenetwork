import { describe, expect, test } from "vitest";
import { opposesRepeat, planAgainOf } from "../src/replies.ts";

describe("negated opposition to a repeat", () => {
  test("not against meeting again accepts, it does not decline", () => {
    for (const reply of [
      "I'm not against meeting again, count me in",
      "I am not against meeting again",
      "not against seeing her again, count me in",
      "I'm not at all against meeting again, count me in",
      "I'm not really against another meeting, count me in",
      "I've never been against meeting again, count me in",
      "I'm no longer against meeting again, count me in",
    ]) {
      expect(opposesRepeat(reply.toLowerCase()), reply).toBe(false);
      expect(planAgainOf(reply), reply).toBe("yes");
    }
  });

  test("real opposition still declines", () => {
    for (const reply of [
      "I'm against meeting again",
      "I'm against it",
      "dead against doing it again",
      "I'd meet again. Actually I'm against meeting again.",
      "I'm not against the venue, but I'm against meeting again",
    ]) {
      expect(planAgainOf(reply), reply).toBe("no");
    }
  });
});
