import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["family stipend benefit", "family stipend benefit program", "family stipend provided benefit", "family stipend allowance benefit", "family stipend stipend benefit", "family stipend coverage benefit", "family stipend perk benefit program", "family stipend access benefit program", "family stipend benefit provided", "employee family stipend benefit", "family stipend benefit program provided", "family stipend benefits", "family stipend benefit included", "family stipend benefit package", "includes family stipend benefit", "free family stipend benefit", "family stipend benefit-program", "family-stipend benefit-program", "family stipend benefit plan", "family stipend benefit offered", "family stipend benefits program", "family stipend-benefit", "family-stipend benefit", "family-stipend-benefit", "family stipend-benefit program", "family stipend benefits package", "employee family stipend benefits", "family stipend benefits included", "family-stipend benefits", "family stipend benefits plan"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["family stipend benefits offered", "includes family stipend benefits", "free family stipend benefits", "a family stipend benefit", "the family stipend benefit", "(family stipend benefit)", "family stipend benefit?", "family stipend benefit:", "family stipend benefits program provided", "family\u2013stipend benefit", "a family stipend benefits", "the family stipend benefits", "free family stipend benefits program", "includes family stipend benefit program", "free family stipend benefit program", "family stipend benefit available", "family stipend benefits available", "employee family stipend benefits program", "our family stipend benefit", "with family stipend benefit", "family stipend\u2013benefit", "family stipend benefit for employees", "family stipend benefits for employees", "family stipend benefit for all employees", "family stipend benefit for staff", "family stipend benefits for staff", "family stipend benefit for all staff", "family stipend benefits for all staff", "family\u2014stipend benefit", "family stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("family stipend benefit.").must).toEqual(onlySql);
  expect(post("family  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
