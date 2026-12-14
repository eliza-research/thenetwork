import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("parseCitedFacts duplicates", () => {
  test("the same cited fact twice is kept once", () => {
    const facts = parseCitedFacts([
      { ref: "P1", field: "intents[0]", fact: "wants a cofounder" },
      { ref: "P1", field: "intents[0]", fact: "wants a cofounder" },
      { ref: "P2", field: "intents[0]", fact: "wants a cofounder" },
    ]);
    expect(facts.length).toBe(2);
  });
  test("distinct facts still parse", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "a", fact: "x" }]).length).toBe(1);
  });
});
