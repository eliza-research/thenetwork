import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting pay stated as between", () => {
  test("reads a between-and pay range like a hyphen range", () => {
    expect(parsePosting("We're hiring a data analyst, between $90k and $120k, remote")).toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, between 90k and 120k, remote")).toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, between $90,000 and $120,000, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  });

  test("a between count with no pay marker is not pay, and controls are unchanged", () => {
    expect(parsePosting("We're hiring a data analyst, between 2 and 3 openings, remote").payMin).toBeUndefined();
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote")).toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, between $120k and $90k, remote").payMin).toBeUndefined();
  });
});
