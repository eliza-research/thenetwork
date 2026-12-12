import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("an equity range is not the posting pay range", () => {
  expect(parsePosting("hiring a data analyst, remote, equity $50k-$80k, salary $90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("hiring a data analyst, remote, stock options $50k-$80k, salary $90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
});

test("a stated salary range is unchanged", () => {
  expect(parsePosting("hiring a data analyst, remote, salary $90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("hiring a data analyst, remote, $90k-$120k, equity included")).toMatchObject({ payMin: 90, payMax: 120 });
});

test("a relocation or commission range is not the posting pay range", () => {
  expect(parsePosting("hiring a data analyst, remote, relocation $10k-$20k, salary $90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("hiring a data analyst, remote, commission $20k-$40k, salary $90k-$120k")).toMatchObject({ payMin: 90, payMax: 120 });
});
