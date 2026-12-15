import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a level refused after it is named is not the posting seniority", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, junior is too junior, senior").seniority).toBe(3);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, junior? No, senior").seniority).toBe(3);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, mid-level is too low, senior").seniority).toBe(3);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, level 5 is too high, level 3").seniority).toBe(3);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, level 2 is too low, level 4").seniority).toBe(4);
});

test("a stated level is unchanged", () => {
  expect(parsePosting("hiring a junior data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, level 3, no experience needed").seniority).toBe(3);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not junior, senior level").seniority).toBe(3);
});
