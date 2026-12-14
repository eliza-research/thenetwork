import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vacation days benefit", "vacation days benefit program", "vacation days provided benefit", "vacation days allowance benefit", "vacation days stipend benefit", "vacation days coverage benefit", "vacation days perk benefit program", "vacation days access benefit program", "vacation days benefit provided", "employee vacation days benefit", "vacation days benefit program provided", "vacation days benefits", "vacation days benefit included", "vacation days benefit package", "includes vacation days benefit", "free vacation days benefit", "vacation days benefit-program", "vacation-days benefit-program", "vacation days benefit plan", "vacation days benefit offered", "vacation days benefits program", "vacation days-benefit", "vacation-days benefit", "vacation-days-benefit", "vacation days-benefit program", "vacation days benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee vacation days benefits", "vacation days benefits included", "vacation-days benefits", "vacation days benefits plan", "vacation days benefits offered", "includes vacation days benefits", "free vacation days benefits", "a vacation days benefit", "the vacation days benefit", "(vacation days benefit)", "vacation days benefit?", "vacation days benefit:", "vacation days benefits program provided", "vacation\u2013days benefit", "a vacation days benefits", "the vacation days benefits", "free vacation days benefits program", "includes vacation days benefit program", "free vacation days benefit program", "vacation days benefit available", "vacation days benefits available", "employee vacation days benefits program", "our vacation days benefit", "with vacation days benefit", "vacation days\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vacation days benefit.").must).toEqual(onlySql);
  expect(post("vacation  days benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
