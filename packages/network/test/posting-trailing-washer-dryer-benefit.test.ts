import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["washer dryer benefit", "washer dryer benefit program", "washer dryer provided benefit", "washer dryer allowance benefit", "washer dryer stipend benefit", "washer dryer coverage benefit", "washer dryer perk benefit program", "washer dryer access benefit program", "washer dryer benefit provided", "employee washer dryer benefit", "washer dryer benefit program provided", "washer dryer benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["washer dryer benefit included", "washer-dryer benefit", "washer-dryer benefit program", "washer dryer benefit package", "includes washer dryer benefit", "free washer dryer benefit", "washer dryer benefit-program", "washer-dryer benefit-program", "washer dryer-benefit", "washer-dryer-benefit", "washer dryer-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("washer dryer benefit.").must).toEqual(onlySql);
  expect(post("washer  dryer benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("property management").must).toEqual([...onlySql, { skill: "property_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
