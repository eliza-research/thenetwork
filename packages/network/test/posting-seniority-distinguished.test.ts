import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a distinguished posting reads at the top seniority level like a principal", () => {
  expect(parsePosting("We're hiring a distinguished engineer, $260k-$320k, remote").seniority).toBe(5);
  expect(parsePosting("We're hiring a principal engineer, $220k-$260k, remote").seniority).toBe(5);
  expect(parsePosting("We're hiring a staff engineer, $200k-$240k, remote").seniority).toBe(4);
  expect(parsePosting("We're hiring a senior engineer, $160k-$200k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring a senior engineer, not distinguished, $160k-$200k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring an engineer, not distinguished, $120k-$160k, remote").seniority).toBeUndefined();
  expect(parsePosting("We're hiring an engineer, $120k-$160k, remote").seniority).toBeUndefined();
});
