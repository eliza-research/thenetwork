import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hazard pay benefit", "hazard pay benefit program", "hazard pay provided benefit", "hazard pay allowance benefit", "hazard pay stipend benefit", "hazard pay coverage benefit", "hazard pay perk benefit program", "hazard pay access benefit program", "hazard pay benefit provided", "employee hazard pay benefit", "hazard pay benefit program provided", "hazard pay benefits", "hazard pay benefit included", "hazard pay benefit package", "includes hazard pay benefit", "free hazard pay benefit", "hazard pay benefit-program", "hazard-pay benefit-program", "hazard pay benefit plan", "hazard pay benefit offered", "hazard pay benefits program", "hazard pay-benefit", "hazard-pay benefit", "hazard-pay-benefit", "hazard pay-benefit program", "hazard pay benefits package", "employee hazard pay benefits", "hazard pay benefits included", "hazard-pay benefits", "hazard pay benefits plan", "hazard pay benefits offered", "includes hazard pay benefits", "free hazard pay benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a hazard pay benefit", "the hazard pay benefit", "(hazard pay benefit)", "hazard pay benefit?", "hazard pay benefit:", "hazard pay benefits program provided", "hazard\u2013pay benefit", "a hazard pay benefits", "the hazard pay benefits", "free hazard pay benefits program", "includes hazard pay benefit program", "free hazard pay benefit program", "hazard pay benefit available", "hazard pay benefits available", "employee hazard pay benefits program", "our hazard pay benefit", "with hazard pay benefit", "hazard pay\u2013benefit", "hazard pay benefit for employees", "hazard pay benefits for employees", "hazard pay benefit for all employees", "hazard pay benefits for all employees", "hazard pay benefit for staff", "hazard pay benefits for staff", "hazard pay benefit for all staff", "hazard pay benefits for all staff", "hazard\u2014pay benefit", "hazard pay\u2014benefit", "hazard\u2014pay benefits", "hazard pay\u2014benefits", "hazard\u2013pay benefits", "hazard pay\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hazard pay benefit.").must).toEqual(onlySql);
  expect(post("hazard  pay benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
