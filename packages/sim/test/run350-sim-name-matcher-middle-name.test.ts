import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";

describe("sim-name-matcher-middle-name", () => {
  test("sim-name-matcher-middle-name", () => {
    { const match = simulatedNameMatcher([{ id: "m1" as never, name: "Mary Jane Watson" }, { id: "m2" as never, name: "Mary Jones" }]); expect(match("Mary W. said hi")).toEqual(["m1"]); expect(match("Mary J. said hi")).toEqual(["m2"]); }
    { const match = simulatedNameMatcher([{ id: "m1" as never, name: "Mary Watson" }]); expect(match("Mary W. said hi")).toEqual(["m1"]); expect(match("nobody said hi")).toEqual([]); }
  });
});
