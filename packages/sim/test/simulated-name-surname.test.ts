import { describe, expect, test } from "vitest";
import { simulatedNameMatcher } from "../src/simulated-names.ts";
import type { MemberId } from "@thenetwork/core";

describe("simulatedNameMatcher surname initial", () => {
  test("a three-part name matches by its surname initial", () => {
    const match = simulatedNameMatcher([
      { id: "m" as MemberId, name: "Mary Jane Watson" },
      { id: "j" as MemberId, name: "John Smith" },
    ]);
    expect(match("Mary W. met John S.")).toEqual(["m", "j"]);
    expect(match("Mary J. was there")).toEqual([]);
  });
  test("two-part and one-part names are unchanged", () => {
    const match = simulatedNameMatcher([
      { id: "j" as MemberId, name: "John Smith" },
      { id: "r" as MemberId, name: "Rae" },
    ]);
    expect(match("John S. and Rae")).toEqual(["j", "r"]);
    expect(match("John Smith")).toEqual(["j"]);
  });
});
