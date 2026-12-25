import { describe, expect, it } from "vitest";
import { parseCareerCliArgs } from "../src/apps/career/cli.ts";

describe("parseCareerCliArgs validation and flag parsing", () => {
  it("supports both --flag=value and --flag value forms and deduplicates arms", () => {
    const opts = parseCareerCliArgs([
      "--seeds=1-2",
      "--per-city=120",
      "--jobs", "30",
      "--weeks=6",
      "--arms=pack,keyword,pack",
      "--realism=v1",
      "--gate-arm=pack",
      "--json=out.json",
      "--impact",
    ]);
    expect(opts).toEqual({
      seeds: [1, 2],
      perCity: 120,
      jobsPerCity: 30,
      weeks: 6,
      arms: ["pack", "keyword"],
      realismName: "v1",
      gateArm: "pack",
      impact: true,
      jsonOut: "out.json",
    });
  });

  it("rejects non-positive/fractional/NaN weeks and flags missing a value", () => {
    expect(() => parseCareerCliArgs(["--weeks", "0"])).toThrow();
    expect(() => parseCareerCliArgs(["--weeks=-3"])).toThrow();
    expect(() => parseCareerCliArgs(["--weeks=2.5"])).toThrow();
    expect(() => parseCareerCliArgs(["--weeks=abc"])).toThrow();
    expect(() => parseCareerCliArgs(["--arms"])).toThrow(/missing value for --arms/);
    expect(() => parseCareerCliArgs(["--json", "--impact"])).toThrow(/missing value for --json/);
    expect(() => parseCareerCliArgs(["--json="])).toThrow(/missing value for --json/);
  });
});
