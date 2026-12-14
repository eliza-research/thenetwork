import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mortgage advice benefit", "mortgage advice benefit program", "mortgage advice provided benefit", "mortgage advice allowance benefit", "mortgage advice stipend benefit", "mortgage advice coverage benefit", "mortgage advice perk benefit program", "mortgage advice access benefit program", "mortgage advice benefit provided", "employee mortgage advice benefit", "mortgage advice benefit program provided", "mortgage advice benefits", "mortgage advice benefit included", "mortgage advice benefit package", "includes mortgage advice benefit", "free mortgage advice benefit", "mortgage advice benefit-program", "mortgage-advice benefit-program", "mortgage advice benefit plan", "mortgage advice benefit offered", "mortgage advice benefits program", "mortgage advice-benefit", "mortgage-advice benefit", "mortgage-advice-benefit", "mortgage advice-benefit program", "mortgage advice benefits package", "employee mortgage advice benefits", "mortgage advice benefits included", "mortgage-advice benefits", "mortgage advice benefits plan", "mortgage advice benefits offered", "includes mortgage advice benefits", "free mortgage advice benefits", "a mortgage advice benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the mortgage advice benefit", "(mortgage advice benefit)", "mortgage advice benefit?", "mortgage advice benefit:", "mortgage\u2013advice benefit", "a mortgage advice benefits", "the mortgage advice benefits", "free mortgage advice benefits program", "includes mortgage advice benefit program", "free mortgage advice benefit program", "mortgage advice benefit available", "mortgage advice benefits available", "our mortgage advice benefit", "with mortgage advice benefit", "mortgage advice\u2013benefit", "mortgage advice benefit for employees", "mortgage advice benefits for employees", "mortgage advice benefit for staff", "mortgage advice benefits for staff", "mortgage advice benefit for all staff", "mortgage advice benefits for all staff", "mortgage\u2014advice benefit", "mortgage advice\u2014benefit", "mortgage\u2014advice benefits", "mortgage advice\u2014benefits", "mortgage\u2013advice benefits", "mortgage advice\u2013benefits", "mortgage advice-benefits", "mortgage-advice-benefits", "mortgage advice-benefits program", "mortgage-advice benefits program", "mortgage advice benefit for all employees", "mortgage advice benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mortgage advice benefit.").must).toEqual(onlySql);
  expect(post("mortgage  advice benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
