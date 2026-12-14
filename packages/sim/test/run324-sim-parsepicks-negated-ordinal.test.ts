import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-parsepicks-negated-ordinal", () => {
  test("sim-parsepicks-negated-ordinal", () => {
    const options = [{ key: "1" }, { key: "2" }, { key: "3" }];
    expect(parsePlanPicks("Not the first, the second works", options)).toEqual(["2"]);
    expect(parsePlanPicks("The first and third", options)).toEqual(["1", "3"]); expect(parsePlanPicks("Not the first two, the third", options)).toEqual(["3"]);
  });
});
