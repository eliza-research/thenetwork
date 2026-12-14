import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["team lunch benefit", "team lunch benefit program", "team lunch provided benefit", "team lunch allowance benefit", "team lunch stipend benefit", "team lunch coverage benefit", "team lunch perk benefit program", "team lunch access benefit program", "team lunch benefit provided", "employee team lunch benefit", "team lunch benefit program provided", "team lunch benefits", "team lunch benefit included", "team lunch benefit package", "includes team lunch benefit", "free team lunch benefit", "team lunch benefit-program", "team-lunch benefit-program", "team lunch benefit plan", "team lunch benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["team lunch benefits program", "team lunch-benefit", "team-lunch benefit", "team-lunch-benefit", "team lunch-benefit program", "team lunch benefits package", "employee team lunch benefits", "team lunch benefits included", "team-lunch benefits", "team lunch benefits plan", "team lunch benefits offered", "includes team lunch benefits", "free team lunch benefits", "a team lunch benefit", "the team lunch benefit", "(team lunch benefit)", "team lunch benefit?", "team lunch benefit:", "team lunch benefits program provided", "team\u2013lunch benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("team lunch benefit.").must).toEqual(onlySql);
  expect(post("team  lunch benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
