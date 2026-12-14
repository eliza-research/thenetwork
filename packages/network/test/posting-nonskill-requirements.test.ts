import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "hiring a data analyst, $90k-$120k, hybrid in Brooklyn, requirements: SQL, ";

test("a degree, location, eligibility or start-date item is not a must-have skill", () => {
  for (const item of ["bachelor's degree", "master's degree in statistics", "degree in statistics", "BS degree", "high school diploma", "based in Brooklyn", "start ASAP", "able to start immediately", "immediate availability", "available to start Monday", "authorized to work in the US", "eligible to work in the US", "work authorization", "US citizen", "green card", "background check", "drug test", "valid driver's license", "PhD", "MBA", "work permit", "visa sponsorship", "bachelor's in statistics", "BS in computer science", "master's in data science", "18 or older", "must be 18+"])
    expect(parsePosting(base + item).must).toEqual([{ skill: "sql", level: 2 }]);
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, nice to have: Python, bachelor's degree").nice).toEqual(["python"]);
});

test("a stated skill list is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, Python").must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
