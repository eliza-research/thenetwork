import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["overtime pay benefit", "overtime pay benefit program", "overtime pay provided benefit", "overtime pay allowance benefit", "overtime pay stipend benefit", "overtime pay coverage benefit", "overtime pay perk benefit program", "overtime pay access benefit program", "overtime pay benefit provided", "employee overtime pay benefit", "overtime pay benefit program provided", "overtime pay benefits", "overtime pay benefit included", "overtime pay benefit package", "includes overtime pay benefit", "free overtime pay benefit", "overtime pay benefit-program", "overtime-pay benefit-program", "overtime pay benefit plan", "overtime pay benefit offered", "overtime pay benefits program", "overtime pay-benefit", "overtime-pay benefit", "overtime-pay-benefit", "overtime pay-benefit program", "overtime pay benefits package", "employee overtime pay benefits", "overtime pay benefits included", "overtime-pay benefits", "overtime pay benefits plan", "overtime pay benefits offered", "includes overtime pay benefits", "free overtime pay benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a overtime pay benefit", "the overtime pay benefit", "(overtime pay benefit)", "overtime pay benefit?", "overtime pay benefit:", "overtime pay benefits program provided", "overtime\u2013pay benefit", "a overtime pay benefits", "the overtime pay benefits", "free overtime pay benefits program", "includes overtime pay benefit program", "free overtime pay benefit program", "overtime pay benefit available", "overtime pay benefits available", "employee overtime pay benefits program", "our overtime pay benefit", "with overtime pay benefit", "overtime pay\u2013benefit", "overtime pay benefit for employees", "overtime pay benefits for employees", "overtime pay benefit for all employees", "overtime pay benefits for all employees", "overtime pay benefit for staff", "overtime pay benefits for staff", "overtime pay benefit for all staff", "overtime pay benefits for all staff", "overtime\u2014pay benefit", "overtime pay\u2014benefit", "overtime\u2014pay benefits", "overtime pay\u2014benefits", "overtime\u2013pay benefits", "overtime pay\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("overtime pay benefit.").must).toEqual(onlySql);
  expect(post("overtime  pay benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
