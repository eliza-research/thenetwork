import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

describe("sim-parsepicks-both", () => {
  test("sim-parsepicks-both", () => {
    const options = [{ key: "1" }, { key: "2" }, { key: "3" }];
    expect(parsePlanPicks("Both work for me.", options)).toEqual(["1", "2"]);
    expect(parsePlanPicks("All of them!", options)).toEqual(["1", "2", "3"]);
  });
});
