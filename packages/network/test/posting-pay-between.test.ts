import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting pay stated as between", () => {
  test("reads a between-and pay range like a hyphen range", () => {
    expect(parsePosting("We're hiring a data analyst, between $90k and $120k, remote")).toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, between 90k and 120k, remote")).toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, between $90,000 and $120,000, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  });

  test("the pay phrase stays out of the title and preserves exact yearly amounts", () => {
    expect(parsePosting("We're hiring a data analyst between $90,500 and $120,750 per year, remote"))
      .toMatchObject({ title: "data analyst", payMin: 90.5, payMax: 120.75 });
    expect(parsePosting("We're hiring 2 analysts between 90k and 120k, remote"))
      .toMatchObject({ title: "analysts", openings: 2, payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring an analyst, hybrid in Brooklyn between $90k and $120k"))
      .toMatchObject({ area: "brooklyn", payMin: 90, payMax: 120 });
  });

  test.each([
    "between $10,000 and $12,000 per month", "between $10k and $12k/mo", "between $10k and $12k weekly",
    "monthly pay between $10k and $12k", "between $10k and $12k every two weeks", "between $10k and $12k bi-weekly",
    "between $90k and $120,00", "between $90k and $120k/month", "between $10k and $12k weekly bonus",
  ])("does not publish a yearly range for %s", text => {
    const draft = parsePosting("We're hiring a data analyst, " + text + ", remote");
    expect(draft.payMin).toBeUndefined();
    expect(draft.payMax).toBeUndefined();
  });

  test("a separate bonus does not replace the stated annual salary", () => {
    expect(parsePosting("We're hiring an analyst, between $15k and $25k sign-on bonus, $90k-$120k annual"))
      .toMatchObject({ payMin: 90, payMax: 120 });
  });

  test("a between count with no pay marker is not pay, and controls are unchanged", () => {
    expect(parsePosting("We're hiring a data analyst, between 2 and 3 openings, remote").payMin).toBeUndefined();
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote")).toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, between $120k and $90k, remote").payMin).toBeUndefined();
  });
});
