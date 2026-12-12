import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a new-grad role reads at entry seniority like a junior role", () => {
  expect(parsePosting("We're hiring a new grad data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a new graduate data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a recent graduate data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a recent grad data analyst, $90k-$120k, remote").seniority).toBe(1);
});

test("existing seniority readings are unchanged", () => {
  expect(parsePosting("We're hiring a junior data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring an entry level data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a senior data analyst, $90k-$120k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").seniority).toBeUndefined();
});
