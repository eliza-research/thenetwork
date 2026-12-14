import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rental assistance benefit", "rental assistance benefit program", "rental assistance provided benefit", "rental assistance allowance benefit", "rental assistance stipend benefit", "rental assistance coverage benefit", "rental assistance perk benefit program", "rental assistance access benefit program", "rental assistance benefit provided", "employee rental assistance benefit", "rental assistance benefits", "rental assistance benefit included", "rental assistance benefit package", "includes rental assistance benefit", "free rental assistance benefit", "rental assistance benefit-program", "rental-assistance benefit-program", "rental assistance benefit plan", "rental assistance benefit offered", "rental assistance benefits program", "rental assistance-benefit", "rental-assistance benefit", "rental-assistance-benefit", "rental assistance-benefit program", "rental assistance benefits package", "employee rental assistance benefits", "rental assistance benefits included", "rental-assistance benefits", "rental assistance benefits plan", "rental assistance benefits offered", "includes rental assistance benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free rental assistance benefits", "a rental assistance benefit", "the rental assistance benefit", "(rental assistance benefit)", "rental assistance benefit?", "rental assistance benefit:", "rental\u2013assistance benefit", "a rental assistance benefits", "the rental assistance benefits", "free rental assistance benefits program", "free rental assistance benefit program", "rental assistance benefit available", "rental assistance benefits available", "our rental assistance benefit", "with rental assistance benefit", "rental assistance\u2013benefit", "rental assistance benefit for employees", "rental assistance benefits for employees", "rental assistance benefit for staff", "rental assistance benefits for staff", "rental assistance benefit for all staff", "rental assistance benefits for all staff", "rental\u2014assistance benefit", "rental assistance\u2014benefit", "rental\u2014assistance benefits", "rental assistance\u2014benefits", "rental\u2013assistance benefits", "rental assistance\u2013benefits", "rental assistance-benefits", "rental-assistance-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rental assistance benefit.").must).toEqual(onlySql);
  expect(post("rental  assistance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
