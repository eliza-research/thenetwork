import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["health savings benefit", "health savings benefit program", "health savings provided benefit", "health savings allowance benefit", "health savings stipend benefit", "health savings coverage benefit", "health savings perk benefit program", "health savings access benefit program", "health savings benefit provided", "employee health savings benefit", "health savings benefit program provided", "health savings benefits", "health savings benefit included", "health savings benefit package", "includes health savings benefit", "free health savings benefit", "health savings benefit-program", "health-savings benefit-program", "health savings benefit plan", "health savings benefit offered", "health savings benefits program", "health savings-benefit", "health-savings benefit", "health-savings-benefit", "health savings-benefit program", "health savings benefits package", "employee health savings benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["health savings benefits included", "health-savings benefits", "health savings benefits plan", "health savings benefits offered", "includes health savings benefits", "free health savings benefits", "a health savings benefit", "the health savings benefit", "(health savings benefit)", "health savings benefit?", "health savings benefit:", "health savings benefits program provided", "health\u2013savings benefit", "a health savings benefits", "the health savings benefits", "free health savings benefits program", "includes health savings benefit program", "free health savings benefit program", "health savings benefit available", "health savings benefits available", "employee health savings benefits program", "our health savings benefit", "with health savings benefit", "health savings\u2013benefit", "health savings benefit for employees", "health savings benefits for employees", "health savings benefit for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("health savings benefit.").must).toEqual(onlySql);
  expect(post("health  savings benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
