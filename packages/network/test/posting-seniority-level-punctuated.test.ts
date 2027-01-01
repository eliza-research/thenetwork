import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a punctuated numeric level is read as the posting seniority", () => {
  expect(parsePosting("We're hiring a data analyst, level-3, $90k-$120k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring a data analyst, level: 3, $90k-$120k, remote").seniority).toBe(3);
});

test("the spaced level, a refused level, and no level are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, level 3, $90k-$120k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring a data analyst, not level-3, level 4, $90k-$120k, remote").seniority).toBe(4);
  expect(parsePosting("We're hiring a data analyst, not level: 3, $90k-$120k, remote").seniority).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, not level- 3, level 4, $90k-$120k, remote").seniority).toBe(4);
  expect(parsePosting("We're hiring a data analyst, not level - 3, level 4, $90k-$120k, remote").seniority).toBe(4);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").seniority).toBeUndefined();
});
