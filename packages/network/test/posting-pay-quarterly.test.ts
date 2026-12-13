import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting pay stated per quarter or semester", () => {
  test.each([
    "$15k-$20k per quarter", "quarterly pay $15k-$20k", "between $15k and $20k a quarter",
    "$15k-$20k/quarter", "$15k-$20k every quarter", "$15k-$20k quarterly",
    "$20k-$25k per semester",
  ])("does not publish a yearly range for %s", text => {
    const draft = parsePosting("We're hiring a data analyst, " + text + ", remote");
    expect(draft.payMin).toBeUndefined();
    expect(draft.payMax).toBeUndefined();
  });

  test("yearly ranges and quarterly context elsewhere are unchanged", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k per year, remote"))
      .toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, $90k-$120k annual, remote"))
      .toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring a data analyst, quarterly reviews, $90k-$120k, remote"))
      .toMatchObject({ payMin: 90, payMax: 120 });
    expect(parsePosting("We're hiring an analyst, $15k-$25k sign-on bonus, $90k-$120k annual"))
      .toMatchObject({ payMin: 90, payMax: 120 });
  });
});
