import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a benefit range is not the posting pay range", () => {
  for (const lead of ["401k match $15k-$20k", "401(k) match of $15k-$20k", "retirement match $15k-$20k", "health stipend $12k-$15k", "401k matching $15k-$20k", "401(k) matching $15k-$20k", "retirement matching $15k-$20k", "pension match $15k-$20k", "employer match $15k-$20k", "HSA contribution $15k-$20k"]) {
    expect(parsePosting(`hiring a designer, remote, ${lead}, salary $90k-$120k`), lead).toMatchObject({ payMin: 90, payMax: 120 });
  }
});

test("a benefit range alone leaves pay unstated", () => {
  const draft = parsePosting("hiring a designer, remote, 401k match $15k-$20k");
  expect(draft.payMin).toBeUndefined();
  expect(draft.payMax).toBeUndefined();
});

test("a salary range before a benefit range is unchanged", () => {
  expect(parsePosting("hiring a designer, remote, salary $90k-$120k, 401k match $15k-$20k")).toMatchObject({ payMin: 90, payMax: 120 });
});

test("a benefit named after its range is not the posting pay range", () => {
  for (const phrase of ["$15k-$20k 401k match", "$15k-$20k in retirement matching", "$15k-$20k as an HSA contribution", "$15k-$20k is our pension match", "$15k-$20k employer match", "$12k-$15k annual stipend"]) {
    expect(parsePosting(`hiring a designer, remote, ${phrase}, salary $90k-$120k`), phrase).toMatchObject({ payMin: 90, payMax: 120 });
  }
});

test("intervening words between a benefit and its range still disqualify it", () => {
  for (const phrase of ["401k company match $15k-$20k", "retirement plan matching $15k-$20k", "401k matching contribution of $15k-$20k", "HSA employer contribution $15k-$20k", "401k match worth $15k-$20k", "stipend for health care $12k-$15k", "401k match up to $15k-$20k"]) {
    expect(parsePosting(`hiring a designer, remote, ${phrase}, salary $90k-$120k`), phrase).toMatchObject({ payMin: 90, payMax: 120 });
  }
});

test("a benefit mention near a salary range does not swallow the salary", () => {
  for (const text of [
    "hiring a designer, remote, 401k match, salary $90k-$120k",
    "hiring a designer, remote, salary $90k-$120k plus 401k match",
    "hiring a designer, remote, $90k-$120k salary, 401k match included",
    "hiring a designer, remote, retirement plan, salary $90k-$120k",
  ]) {
    expect(parsePosting(text), text).toMatchObject({ payMin: 90, payMax: 120 });
  }
});
