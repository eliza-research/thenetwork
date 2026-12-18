import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "hiring a data analyst, $90k-$120k, hybrid in Brooklyn, requirements: SQL, ";

test("a skill named before \"experience\" is the must-have skill", () => {
  for (const item of [
    "3+ years of Python experience",
    "3 years Python experience",
    "3 years' Python experience",
    "3 yrs of Python experience",
    "at least 3 years of Python experience",
    "3 years of hands-on Python experience",
  ]) {
    expect(parsePosting(base + item).must, item).toEqual([
      { skill: "sql", level: 2 },
      { skill: "python", level: 2 },
    ]);
  }
  expect(parsePosting(base + "five years of data analysis experience").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "data_analysis", level: 2 },
  ]);
});

test("a generic years-of-experience item names no skill", () => {
  for (const item of [
    "3 years of experience",
    "3 years of relevant experience",
    "3 years of professional experience",
    "3 years of work experience",
  ]) {
    expect(parsePosting(base + item).must, item).toEqual([{ skill: "sql", level: 2 }]);
  }
});

test("the skill after \"experience in\" still reads as before", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, requirements: 3+ years of experience in SQL").must)
    .toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting(base + "Python").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
});
