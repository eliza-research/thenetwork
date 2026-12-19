import { describe, expect, test } from "vitest";
import { parsePlanPicks } from "../src/plans.ts";

const two = [{ key: "1" }, { key: "2" }];
const three = [{ key: "1" }, { key: "2" }, { key: "3" }];

describe("parsePlanPicks pair words", () => {
  test('"both" and "either" pick the pair when two options were offered', () => {
    expect(parsePlanPicks("Both!", two)).toEqual(["1", "2"]);
    expect(parsePlanPicks("Either works for me.", two)).toEqual(["1", "2"]);
  });

  test('"both" does not pick every option when three were offered', () => {
    expect(parsePlanPicks("Both!", three)).toEqual([]);
    expect(parsePlanPicks("Either works for me.", three)).toEqual([]);
  });

  test('"all of them" still picks every option', () => {
    expect(parsePlanPicks("All of them!", three)).toEqual(["1", "2", "3"]);
  });
});
