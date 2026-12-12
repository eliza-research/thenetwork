import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a labelled bare salary range reads as yearly pay", () => {
  expect(parsePosting("We're hiring a data analyst, salary: 90,000-120,000, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("We're hiring a data analyst, compensation 90,000-120,000, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("We're hiring a data analyst, 90,000-120,000 per year, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("We're hiring a data analyst, 90,000 to 120,000 annually, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("We're hiring a data analyst, salary is 90,000-120,000, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("We're hiring a data analyst, compensation is 90,000-120,000, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("We're hiring a data analyst, 90,000-120,000 yearly, remote")).toMatchObject({ payMin: 90, payMax: 120 });
});

test("an unlabelled or non-yearly bare range is still not yearly pay", () => {
  expect(parsePosting("We're hiring a data analyst, 90,000-120,000, remote").payMin).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, salary: 10,000-12,000 per month, remote").payMin).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, salary is 10,000-12,000 per month, remote").payMin).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90,000-$120,000, remote")).toMatchObject({ payMin: 90, payMax: 120 });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote")).toMatchObject({ payMin: 90, payMax: 120 });
});
