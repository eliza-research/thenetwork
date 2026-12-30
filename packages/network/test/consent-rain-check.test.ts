import { describe, expect, test } from "vitest";
import { parseYesNo } from "../src/classify.ts";

describe("consent rain-check counter-offer", () => {
  const counters = [
    "can we rain-check?",
    "let's rain-check",
    "rain-check it",
    "rain check",
    "raincheck",
  ];
  for (const text of counters) {
    test(`"${text}" reads as a counter-offer`, () => {
      expect(parseYesNo(text)).toBe("counter");
    });
  }

  test("rain or check alone is not a counter-offer", () => {
    expect(parseYesNo("rain")).toBe("unclear");
    expect(parseYesNo("train check")).toBe("unclear");
    expect(parseYesNo("check the rain")).toBe("unclear");
  });
});
