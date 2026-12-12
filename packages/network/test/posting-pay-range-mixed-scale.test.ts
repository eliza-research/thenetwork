import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a bare thousands low end reads against a full-dollar high end", () => {
  const post = parsePosting("We're hiring a data analyst, $90-$120,000, remote");
  expect(post.payMin).toBe(90);
  expect(post.payMax).toBe(120);
  const decimal = parsePosting("We're hiring a data analyst, $90.5-$120,750, remote");
  expect(decimal.payMin).toBe(90.5);
  expect(decimal.payMax).toBe(120.75);
});

test("a reversed mixed-scale range still records no pay", () => {
  const post = parsePosting("We're hiring a data analyst, $500-$120,000, remote");
  expect(post.payMin).toBeUndefined();
  expect(post.payMax).toBeUndefined();
});

test.each([
  "$90,000 - 150 applicants", "$90,000 - 401(k)", "$90,000 - 120 days",
  "$90,000 - 200 openings", "-$90-$120,000", "1/90-$120,000",
])("does not infer pay from a count or partial amount in %s", text => {
  const draft = parsePosting("We're hiring a data analyst, " + text + ", remote");
  expect(draft.payMin).toBeUndefined();
  expect(draft.payMax).toBeUndefined();
});

test("job type refusals and exact annual pay are independent", () => {
  expect(parsePosting("Hiring a data analyst, parttime, not full-time, $90.5-$120,750"))
    .toMatchObject({ jobType: "part_time", payMin: 90.5, payMax: 120.75 });
  expect(parsePosting("Hiring a data analyst, fulltime, no part-time roles, $90k-$120k"))
    .toMatchObject({ jobType: "full_time", payMin: 90, payMax: 120 });
});
