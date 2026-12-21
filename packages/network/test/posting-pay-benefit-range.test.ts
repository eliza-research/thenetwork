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
