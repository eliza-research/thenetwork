import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply rain-check counter-offer", () => {
  const counters = [
    "can we rain-check?",
    "let's rain-check",
    "rain-check it",
    "rain check",
    "raincheck",
  ];
  for (const text of counters) {
    test(`"${text}" reads as a counter-offer`, () => {
      expect(parseReply(text).counter).toBe(true);
    });
  }

  test("rain or check alone is not a counter-offer", () => {
    expect(parseReply("rain").counter).toBe(false);
    expect(parseReply("train check").counter).toBe(false);
    expect(parseReply("check the rain").counter).toBe(false);
  });
});
