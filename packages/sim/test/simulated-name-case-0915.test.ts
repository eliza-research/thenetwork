import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

describe("simulatedNameMatcher letter case", () => {
  test("a mention in another letter case still matches", () => {
    const match = simulatedNameMatcher([
      { id: "rae" as never, name: "Rae Vale" },
      { id: "sam" as never, name: "Sam Chen" },
    ]);
    expect(match("rae vale said hi")).toEqual(["rae"]);
    expect(match("RAE said hi")).toEqual(["rae"]);
    expect(match("Sam c. said hi")).toEqual(["sam"]);
  });
  test("names differing only by case stay ambiguous on the shared form", () => {
    const match = simulatedNameMatcher([
      { id: "a" as never, name: "Rae Vale" },
      { id: "b" as never, name: "rae Smith" },
    ]);
    expect(match("Rae said hi")).toEqual([]);
    expect(match("rae vale said hi")).toEqual(["a"]);
  });
});
