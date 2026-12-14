import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["partner discounts benefit", "partner discounts benefit program", "partner discounts provided benefit", "partner discounts allowance benefit", "partner discounts stipend benefit", "partner discounts coverage benefit", "partner discounts perk benefit program", "partner discounts access benefit program", "partner discounts benefit provided", "employee partner discounts benefit", "partner discounts benefits", "partner discounts benefit included", "partner discounts benefit package", "includes partner discounts benefit", "free partner discounts benefit", "partner discounts benefit-program", "partner-discounts benefit-program", "partner discounts benefit plan", "partner discounts benefit offered", "partner discounts benefits program", "partner discounts-benefit", "partner-discounts benefit", "partner-discounts-benefit", "partner discounts-benefit program", "partner discounts benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee partner discounts benefits", "partner discounts benefits included", "partner-discounts benefits", "partner discounts benefits plan", "partner discounts benefits offered", "includes partner discounts benefits", "free partner discounts benefits", "a partner discounts benefit", "the partner discounts benefit", "(partner discounts benefit)", "partner discounts benefit?", "partner discounts benefit:", "partner\u2013discounts benefit", "a partner discounts benefits", "the partner discounts benefits", "free partner discounts benefits program", "free partner discounts benefit program", "partner discounts benefit available", "partner discounts benefits available", "our partner discounts benefit", "with partner discounts benefit", "partner discounts\u2013benefit", "partner discounts benefit for employees", "partner discounts benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("partner discounts benefit.").must).toEqual(onlySql);
  expect(post("partner  discounts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
