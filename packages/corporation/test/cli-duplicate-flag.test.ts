import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("parseCliArgs repeated flags", () => {
  test("a flag given twice is refused instead of the last value winning", () => {
    expect(() => parseCliArgs(["--days", "30", "--days", "90"])).toThrow(/--days/);
    expect(() => parseCliArgs(["--seed=1", "--seed", "2"])).toThrow(/--seed/);
    expect(() => parseCliArgs(["--scenario", "bear", "--scenario=bull"])).toThrow(/--scenario/);
    expect(() => parseCliArgs(["--json", "--json"])).toThrow(/--json/);
  });

  test("each flag once still parses", () => {
    expect(parseCliArgs(["--days", "30", "--seed=7", "--scenario", "bull", "--json"])).toEqual({
      days: 30,
      seed: 7,
      scenario: "bull",
      json: true,
    });
    expect(parseCliArgs([])).toEqual({ days: 90, seed: 13, scenario: "base", json: false });
  });
});
