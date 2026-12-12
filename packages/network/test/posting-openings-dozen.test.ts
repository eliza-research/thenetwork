import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting openings stated as a dozen", () => {
  test("reads a dozen and half a dozen openings whole", () => {
    expect(parsePosting("We're hiring a data analyst, a dozen openings, $90k-$120k, remote").openings).toBe(12);
    expect(parsePosting("We're hiring a data analyst, half a dozen openings, $90k-$120k, remote").openings).toBe(6);
    expect(parsePosting("We're hiring a dozen data analysts, $90k-$120k, remote")).toMatchObject({ openings: 12, title: "data analysts" });
    expect(parsePosting("We're hiring half a dozen data analysts, $90k-$120k, remote")).toMatchObject({ openings: 6, title: "data analysts" });
  });

  test("digit and spelled opening controls are unchanged", () => {
    expect(parsePosting("We're hiring a data analyst, 2 openings, $90k-$120k, remote").openings).toBe(2);
    expect(parsePosting("We're hiring two data analysts, $90k-$120k, remote")).toMatchObject({ openings: 2, title: "data analysts" });
  });
});
