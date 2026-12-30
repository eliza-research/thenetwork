import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply week-after counter-offers", () => {
  const counters = [
    "next week",
    "next week?",
    "the week after",
    "push it to friday",
    "la semana que viene",
    "mejor la semana que viene",
  ];
  for (const text of counters) {
    test(`"${text}" reads as a counter-offer`, () => {
      expect(parseReply(text).counter, text).toBe(true);
    });
  }

  test("next, push and week alone are not counter-offers", () => {
    expect(parseReply("next").counter).toBe(false);
    expect(parseReply("push the button").counter).toBe(false);
    expect(parseReply("the week was long").counter).toBe(false);
  });
});
