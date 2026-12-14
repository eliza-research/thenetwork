import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["catered lunch benefit", "catered lunch benefit program", "catered lunch provided benefit", "catered lunch allowance benefit", "catered lunch stipend benefit", "catered lunch coverage benefit", "catered lunch perk benefit program", "catered lunch access benefit program", "catered lunch benefit provided", "employee catered lunch benefit", "catered lunch benefit program provided", "catered lunch benefits", "catered lunch benefit included", "catered lunch benefit package", "includes catered lunch benefit", "free catered lunch benefit", "catered lunch benefit-program", "catered-lunch benefit-program", "catered lunch benefit plan", "catered lunch benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["catered lunch benefits program", "catered lunch-benefit", "catered-lunch benefit", "catered-lunch-benefit", "catered lunch-benefit program", "catered lunch benefits package", "employee catered lunch benefits", "catered lunch benefits included", "catered-lunch benefits", "catered lunch benefits plan", "catered lunch benefits offered", "includes catered lunch benefits", "free catered lunch benefits", "a catered lunch benefit", "the catered lunch benefit", "(catered lunch benefit)", "catered lunch benefit?", "catered lunch benefit:", "catered lunch benefits program provided", "catered\u2013lunch benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("catered lunch benefit.").must).toEqual(onlySql);
  expect(post("catered  lunch benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
