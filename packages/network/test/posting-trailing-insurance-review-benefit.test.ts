import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["insurance review benefit", "insurance review benefit program", "insurance review provided benefit", "insurance review allowance benefit", "insurance review stipend benefit", "insurance review coverage benefit", "insurance review perk benefit program", "insurance review access benefit program", "insurance review benefit provided", "employee insurance review benefit", "insurance review benefits", "insurance review benefit included", "insurance review benefit package", "includes insurance review benefit", "free insurance review benefit", "insurance review benefit-program", "insurance-review benefit-program", "insurance review benefit plan", "insurance review benefit offered", "insurance review benefits program", "insurance review-benefit", "insurance-review benefit", "insurance-review-benefit", "insurance review-benefit program", "insurance review benefits package", "employee insurance review benefits", "insurance review benefits included", "insurance-review benefits", "insurance review benefits plan", "insurance review benefits offered", "includes insurance review benefits", "free insurance review benefits", "a insurance review benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the insurance review benefit", "(insurance review benefit)", "insurance review benefit?", "insurance review benefit:", "insurance\u2013review benefit", "a insurance review benefits", "the insurance review benefits", "free insurance review benefits program", "free insurance review benefit program", "insurance review benefit available", "insurance review benefits available", "our insurance review benefit", "with insurance review benefit", "insurance review\u2013benefit", "insurance review benefit for employees", "insurance review benefits for employees", "insurance review benefit for staff", "insurance review benefits for staff", "insurance review benefit for all staff", "insurance review benefits for all staff", "insurance\u2014review benefit", "insurance review\u2014benefit", "insurance\u2014review benefits", "insurance review\u2014benefits", "insurance\u2013review benefits", "insurance review\u2013benefits", "insurance review-benefits", "insurance-review-benefits", "insurance review-benefits program", "insurance-review benefits program", "insurance review benefit for all employees", "insurance review benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("insurance review benefit.").must).toEqual(onlySql);
  expect(post("insurance  review benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
