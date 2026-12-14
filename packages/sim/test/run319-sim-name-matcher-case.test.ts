import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

describe("sim-name-matcher-case", () => {
  test("sim-name-matcher-case", () => {
    const match = simulatedNameMatcher([{ id: "m1" as never, name: "Maya Chen" }]);
    expect(match("maya chen said hi")).toEqual(["m1"]);
    expect(match("Maya C. said hi")).toEqual(["m1"]);
    expect(match("someone else")).toEqual([]);
  });
});
