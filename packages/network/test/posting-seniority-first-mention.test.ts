import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("the first stated level is the posting seniority, not a later lower mention", () => {
  expect(parsePosting("We're hiring a senior data analyst to mentor junior analysts, $90k-$120k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring a principal engineer to lead a team, $180k-$220k, remote").seniority).toBe(5);
  expect(parsePosting("We're hiring a staff data analyst, $90k-$120k, remote, junior candidates welcome").seniority).toBe(4);
});

test("existing seniority readings are unchanged", () => {
  expect(parsePosting("We're hiring a junior data analyst, $90k-$120k, remote, senior team").seniority).toBe(1);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, senior role").seniority).toBe(3);
  expect(parsePosting("We're hiring a mid-level data analyst, $90k-$120k, remote").seniority).toBe(2);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, senior role, level 4").seniority).toBe(4);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").seniority).toBeUndefined();
});

test("a subordinate seniority mention is not the posting seniority", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, reports to a senior manager").seniority).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, senior leadership team").seniority).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, mentor junior analysts").seniority).toBeUndefined();
  expect(parsePosting("hiring a senior data analyst, $90k-$120k, remote, reports to a VP").seniority).toBe(3);
});

test("only an explicit job level overrides the first stated seniority", () => {
  const line = "Hiring a staff analyst, reports to a senior staff manager, not level 5. Requirements: SQL level 3, ";
  expect(parsePosting(line + "level 2")).toMatchObject({ seniority: 2, must: [{ skill: "sql", level: 3 }] });
  expect(parsePosting("Hiring an analyst, reports to a senior staff manager").seniority).toBeUndefined();
});
