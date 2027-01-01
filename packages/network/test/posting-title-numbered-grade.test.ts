import { expect, test } from "vitest";
import { isPostingCommand, parsePosting } from "../src/jobs.ts";

test("a numbered grade inside the title keeps the role after the number", () => {
  expect(parsePosting("We're hiring a level 2 support engineer, $90k-$120k, remote"))
    .toMatchObject({ title: "level 2 support engineer", seniority: 2, payMin: 90, payMax: 120, mode: "remote" });
  expect(parsePosting("We're hiring a tier 3 technician, $90k-$120k, remote").title).toBe("tier 3 technician");
  expect(parsePosting("We're hiring a support engineer level 2, $90k-$120k, remote").title).toBe("support engineer level 2");
  expect(isPostingCommand("Hiring a level 2 support engineer, $90k-$120k, remote")).toBe(true);
});

test("a number after the title that is not a grade stays out of the title", () => {
  expect(parsePosting("We're hiring a data analyst, 2 openings, $90k-$120k, remote"))
    .toMatchObject({ title: "data analyst", openings: 2 });
  expect(parsePosting("We're hiring a data analyst 2, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("We're hiring a senior data analyst, $90k-$120k, remote"))
    .toMatchObject({ title: "senior data analyst", seniority: 3 });
});

test("a trailing grade keeps its number before a field terminator", () => {
  expect(parsePosting("We're hiring a support engineer level 2 in Berlin, remote").title)
    .toBe("support engineer level 2");
  expect(parsePosting("We're hiring a support engineer level 2 $90k-$120k, remote").title)
    .toBe("support engineer level 2");
  expect(parsePosting("We're hiring a support engineer grade 4 for our Berlin team, remote").title)
    .toBe("support engineer grade 4");
});

test("a duration or shift clause after a plain title stays out of the title", () => {
  expect(parsePosting("We're hiring a data analyst 2 month contract, $90k-$120k, remote").title)
    .toBe("data analyst");
  expect(parsePosting("We're hiring a nurse 3 shifts per week, $90k, remote").title).toBe("nurse");
});
