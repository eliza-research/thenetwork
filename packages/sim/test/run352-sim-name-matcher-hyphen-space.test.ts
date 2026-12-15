import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

describe("sim-name-matcher-hyphen-space", () => {
  test("sim-name-matcher-hyphen-space", () => {
    { const match = simulatedNameMatcher([{ id: "m1" as never, name: "Mary-Jane Watson" }, { id: "m2" as never, name: "Sam Chen" }]); expect(match("Mary Jane Watson said yes")).toEqual(["m1"]); expect(match("Mary Jane said yes")).toEqual(["m1"]); }
    { const match = simulatedNameMatcher([{ id: "m1" as never, name: "Mary-Jane Watson" }, { id: "m2" as never, name: "Sam Chen" }]); expect(match("Mary-Jane Watson said yes")).toEqual(["m1"]); expect(match("Sam Chen said yes")).toEqual(["m2"]); }
  });
});
