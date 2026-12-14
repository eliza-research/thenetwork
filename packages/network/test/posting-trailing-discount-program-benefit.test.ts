import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["discount program benefit", "discount program benefit program", "discount program provided benefit", "discount program allowance benefit", "discount program stipend benefit", "discount program coverage benefit", "discount program perk benefit program", "discount program access benefit program", "discount program benefit provided", "employee discount program benefit", "discount program benefits", "discount program benefit included", "discount program benefit package", "includes discount program benefit", "free discount program benefit", "discount program benefit-program", "discount-program benefit-program", "discount program benefit plan", "discount program benefit offered", "discount program benefits program", "discount program-benefit", "discount-program benefit", "discount-program-benefit", "discount program-benefit program", "discount program benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee discount program benefits", "discount program benefits included", "discount-program benefits", "discount program benefits plan", "discount program benefits offered", "includes discount program benefits", "free discount program benefits", "a discount program benefit", "the discount program benefit", "(discount program benefit)", "discount program benefit?", "discount program benefit:", "discount\u2013program benefit", "a discount program benefits", "the discount program benefits", "free discount program benefits program", "free discount program benefit program", "discount program benefit available", "discount program benefits available", "our discount program benefit", "with discount program benefit", "discount program\u2013benefit", "discount program benefit for employees", "discount program benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("discount program benefit.").must).toEqual(onlySql);
  expect(post("discount  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
