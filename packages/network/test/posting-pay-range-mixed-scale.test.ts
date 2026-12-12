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
