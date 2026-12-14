import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

describe("sim-name-surname-initial", () => {
  test("sim-name-surname-initial", () => {
    const match = simulatedNameMatcher([{ id: "m1" as never, name: "Mary Jane Watson" }]);
    expect(match("Mary W. said hi")).toEqual(["m1"]);
    expect(match("Mary Jane Watson said hi")).toEqual(["m1"]);
  });
});
