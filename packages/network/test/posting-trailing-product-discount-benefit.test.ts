import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["product discount benefit", "product discount benefit program", "product discount provided benefit", "product discount allowance benefit", "product discount stipend benefit", "product discount coverage benefit", "product discount perk benefit program", "product discount access benefit program", "product discount benefit provided", "employee product discount benefit", "product discount benefits", "product discount benefit included", "product-discount benefit", "product-discount benefit program", "product discount benefit package", "includes product discount benefit", "free product discount benefit", "product discount benefit-program", "product-discount benefit-program", "product discount-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["product-discount-benefit", "product discount-benefit program", "product discount benefit plan", "product discount benefit offered", "product discount benefits program", "product discount benefits package", "employee product discount benefits", "product discount benefits included", "product-discount benefits", "product discount benefits plan", "product discount benefits offered", "includes product discount benefits", "free product discount benefits", "a product discount benefit", "the product discount benefit", "(product discount benefit)", "product discount benefit?", "product discount benefit:", "product\u2013discount benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("product discount benefit.").must).toEqual(onlySql);
  expect(post("product  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
