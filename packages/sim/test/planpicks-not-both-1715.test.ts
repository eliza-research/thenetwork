import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

const options = [{ key: "1" }, { key: "2" }];

describe("parsePlanPicks negation", () => {
  test("not both reads the ordinal that follows", () => {
    expect(parsePlanPicks("Not both, just the first one", options)).toEqual(["1"]);
    expect(parsePlanPicks("Not all of them, the second one", options)).toEqual(["2"]);
  });

  test("a plain both still picks every option", () => {
    expect(parsePlanPicks("Both work for me.", options)).toEqual(["1", "2"]);
  });
});
