import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["team dinner benefit", "team dinner benefit program", "team dinner provided benefit", "team dinner allowance benefit", "team dinner stipend benefit", "team dinner coverage benefit", "team dinner perk benefit program", "team dinner access benefit program", "team dinner benefit provided", "employee team dinner benefit", "team dinner benefit program provided", "team dinner benefits", "team dinner benefit included", "team dinner benefit package", "includes team dinner benefit", "free team dinner benefit", "team dinner benefit-program", "team-dinner benefit-program", "team dinner benefit plan", "team dinner benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["team dinner benefits program", "team dinner-benefit", "team-dinner benefit", "team-dinner-benefit", "team dinner-benefit program", "team dinner benefits package", "employee team dinner benefits", "team dinner benefits included", "team-dinner benefits", "team dinner benefits plan", "team dinner benefits offered", "includes team dinner benefits", "free team dinner benefits", "a team dinner benefit", "the team dinner benefit", "(team dinner benefit)", "team dinner benefit?", "team dinner benefit:", "team dinner benefits program provided", "team\u2013dinner benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("team dinner benefit.").must).toEqual(onlySql);
  expect(post("team  dinner benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
