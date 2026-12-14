import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["housing stipend benefit", "housing stipend benefit program", "housing stipend provided benefit", "housing stipend allowance benefit", "housing stipend stipend benefit", "housing stipend coverage benefit", "housing stipend perk benefit program", "housing stipend access benefit program", "housing stipend benefit provided", "employee housing stipend benefit", "housing stipend benefit program provided", "housing stipend benefits", "housing stipend benefit included", "housing stipend benefit package", "includes housing stipend benefit", "free housing stipend benefit", "housing stipend benefit-program", "housing-stipend benefit-program", "housing stipend benefit plan", "housing stipend benefit offered", "housing stipend benefits program", "housing stipend-benefit", "housing-stipend benefit", "housing-stipend-benefit", "housing stipend-benefit program", "housing stipend benefits package", "employee housing stipend benefits", "housing stipend benefits included", "housing-stipend benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["housing stipend benefits plan", "housing stipend benefits offered", "includes housing stipend benefits", "free housing stipend benefits", "a housing stipend benefit", "the housing stipend benefit", "(housing stipend benefit)", "housing stipend benefit?", "housing stipend benefit:", "housing\u2013stipend benefit", "a housing stipend benefits", "the housing stipend benefits", "free housing stipend benefits program", "includes housing stipend benefit program", "free housing stipend benefit program", "housing stipend benefit available", "housing stipend benefits available", "our housing stipend benefit", "with housing stipend benefit", "housing stipend\u2013benefit", "housing stipend benefit for employees", "housing stipend benefits for employees", "housing stipend benefit for staff", "housing stipend benefits for staff", "housing stipend benefit for all staff", "housing stipend benefits for all staff", "housing\u2014stipend benefit", "housing stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("housing stipend benefit.").must).toEqual(onlySql);
  expect(post("housing  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
