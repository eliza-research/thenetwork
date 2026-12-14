import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["unlimited vacation benefit", "unlimited vacation benefit program", "unlimited vacation provided benefit", "unlimited vacation allowance benefit", "unlimited vacation stipend benefit", "unlimited vacation coverage benefit", "unlimited vacation perk benefit program", "unlimited vacation benefit provided", "employee unlimited vacation benefit", "unlimited vacation benefits", "unlimited vacation benefit included", "unlimited vacation benefit package", "includes unlimited vacation benefit", "free unlimited vacation benefit", "unlimited vacation benefit-program", "unlimited-vacation benefit-program", "unlimited vacation benefit plan", "unlimited vacation benefit offered", "unlimited vacation benefits program", "unlimited vacation-benefit", "unlimited-vacation benefit", "unlimited-vacation-benefit", "unlimited vacation-benefit program", "unlimited vacation benefits package", "employee unlimited vacation benefits", "unlimited vacation benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["unlimited-vacation benefits", "unlimited vacation benefits plan", "unlimited vacation benefits offered", "includes unlimited vacation benefits", "free unlimited vacation benefits", "a unlimited vacation benefit", "the unlimited vacation benefit", "(unlimited vacation benefit)", "unlimited vacation benefit?", "unlimited vacation benefit:", "unlimited\u2013vacation benefit", "a unlimited vacation benefits", "the unlimited vacation benefits", "free unlimited vacation benefits program", "free unlimited vacation benefit program", "unlimited vacation benefit available", "unlimited vacation benefits available", "our unlimited vacation benefit", "with unlimited vacation benefit", "unlimited vacation\u2013benefit", "unlimited vacation benefit for employees", "unlimited vacation benefit for staff", "unlimited vacation benefits for staff", "unlimited vacation benefit for all staff", "unlimited\u2014vacation benefit", "unlimited vacation\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("unlimited vacation benefit.").must).toEqual(onlySql);
  expect(post("unlimited  vacation benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
