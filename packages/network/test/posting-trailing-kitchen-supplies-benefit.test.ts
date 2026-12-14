import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["kitchen supplies benefit", "kitchen supplies benefit program", "kitchen supplies provided benefit", "kitchen supplies allowance benefit", "kitchen supplies stipend benefit", "kitchen supplies coverage benefit", "kitchen supplies perk benefit program", "kitchen supplies access benefit program", "kitchen supplies benefit provided", "employee kitchen supplies benefit", "kitchen supplies benefits", "kitchen supplies benefit included", "kitchen supplies benefit package", "includes kitchen supplies benefit", "free kitchen supplies benefit", "kitchen supplies benefit-program", "kitchen-supplies benefit-program", "kitchen supplies benefit plan", "kitchen supplies benefit offered", "kitchen supplies benefits program", "kitchen supplies-benefit", "kitchen-supplies benefit", "kitchen-supplies-benefit", "kitchen supplies-benefit program", "kitchen supplies benefits package", "employee kitchen supplies benefits", "kitchen supplies benefits included", "kitchen-supplies benefits", "kitchen supplies benefits plan", "kitchen supplies benefits offered", "includes kitchen supplies benefits", "free kitchen supplies benefits", "kitchen supplies benefit for all employees", "kitchen supplies benefits for all employees", "kitchen-supplies benefit program", "kitchen-supplies benefit plan", "kitchen-supplies benefits plan", "kitchen supplies benefit programs", "kitchen supplies benefits programs", "kitchen supplies benefits-program", "kitchen\u2013supplies benefit program", "kitchen\u2014supplies benefit program", "a kitchen supplies benefit program", "the kitchen supplies benefit program", "a kitchen supplies benefits program", "kitchen\u2013supplies\u2013benefit", "kitchen\u2013supplies\u2013benefits", "kitchen\u2014supplies\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a kitchen supplies benefit", "the kitchen supplies benefit", "(kitchen supplies benefit)", "kitchen supplies benefit?", "kitchen supplies benefit:", "kitchen\u2013supplies benefit", "a kitchen supplies benefits", "the kitchen supplies benefits", "free kitchen supplies benefits program", "free kitchen supplies benefit program", "kitchen supplies benefit available", "kitchen supplies benefits available", "our kitchen supplies benefit", "with kitchen supplies benefit", "kitchen supplies\u2013benefit", "kitchen supplies benefit for employees", "kitchen supplies benefits for employees", "kitchen supplies benefit for staff", "kitchen supplies benefits for staff", "kitchen supplies benefit for all staff", "kitchen supplies benefits for all staff", "kitchen\u2014supplies benefit", "kitchen supplies\u2014benefit", "kitchen\u2014supplies benefits", "kitchen supplies\u2014benefits", "kitchen\u2013supplies benefits", "kitchen supplies\u2013benefits", "kitchen supplies-benefits", "kitchen-supplies-benefits", "kitchen supplies-benefits program", "kitchen-supplies benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("kitchen supplies benefit.").must).toEqual(onlySql);
  expect(post("kitchen  supplies benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
