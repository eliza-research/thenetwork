import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fraud protection benefit", "fraud protection benefit program", "fraud protection provided benefit", "fraud protection allowance benefit", "fraud protection stipend benefit", "fraud protection coverage benefit", "fraud protection perk benefit program", "fraud protection access benefit program", "fraud protection benefit provided", "employee fraud protection benefit", "fraud protection benefits", "fraud protection benefit included", "fraud-protection benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fraud-protection benefit program", "fraud protection benefit package", "includes fraud protection benefit", "free fraud protection benefit", "fraud protection benefit-program", "fraud-protection benefit-program", "fraud protection-benefit", "fraud-protection-benefit", "fraud protection-benefit program", "fraud protection benefit plan", "fraud protection benefit offered", "fraud protection benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fraud protection benefit.").must).toEqual(onlySql);
  expect(post("fraud  protection benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
