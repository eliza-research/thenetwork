import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["retirement matching benefit", "retirement matching benefit program", "retirement matching provided benefit", "retirement matching allowance benefit", "retirement matching stipend benefit", "retirement matching coverage benefit", "retirement matching perk benefit program", "retirement matching benefit provided", "employee retirement matching benefit", "retirement matching benefits", "retirement matching benefit included", "retirement matching benefit package", "includes retirement matching benefit", "free retirement matching benefit", "retirement matching benefit-program", "retirement-matching benefit-program", "retirement matching benefit plan", "retirement matching benefit offered", "retirement matching benefits program", "retirement matching-benefit", "retirement-matching benefit", "retirement-matching-benefit", "retirement matching-benefit program", "retirement matching benefits package", "employee retirement matching benefits", "retirement matching benefits included", "retirement-matching benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["retirement matching benefits plan", "retirement matching benefits offered", "includes retirement matching benefits", "free retirement matching benefits", "a retirement matching benefit", "the retirement matching benefit", "(retirement matching benefit)", "retirement matching benefit?", "retirement matching benefit:", "retirement\u2013matching benefit", "a retirement matching benefits", "the retirement matching benefits", "free retirement matching benefit program", "retirement matching benefit available", "retirement matching benefits available", "our retirement matching benefit", "with retirement matching benefit", "retirement matching\u2013benefit", "retirement matching benefit for staff", "retirement matching benefits for staff", "retirement\u2014matching benefit", "retirement matching\u2014benefit", "retirement\u2014matching benefits", "retirement matching\u2014benefits", "retirement\u2013matching benefits", "retirement matching\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("retirement matching benefit.").must).toEqual(onlySql);
  expect(post("retirement  matching benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
