import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["paid holidays benefit", "paid holidays benefit program", "paid holidays provided benefit", "paid holidays allowance benefit", "paid holidays stipend benefit", "paid holidays coverage benefit", "paid holidays perk benefit program", "paid holidays access benefit program", "paid holidays benefit provided", "employee paid holidays benefit", "paid holidays benefit program provided", "paid holidays benefits", "paid holidays benefit included", "paid holidays benefit package", "includes paid holidays benefit", "free paid holidays benefit", "paid holidays benefit-program", "paid-holidays benefit-program", "paid holidays benefit plan", "paid holidays benefit offered", "paid holidays benefits program", "paid holidays-benefit", "paid-holidays benefit", "paid-holidays-benefit", "paid holidays-benefit program", "paid holidays benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee paid holidays benefits", "paid holidays benefits included", "paid-holidays benefits", "paid holidays benefits plan", "paid holidays benefits offered", "includes paid holidays benefits", "free paid holidays benefits", "a paid holidays benefit", "the paid holidays benefit", "(paid holidays benefit)", "paid holidays benefit?", "paid holidays benefit:", "paid holidays benefits program provided", "paid\u2013holidays benefit", "a paid holidays benefits", "the paid holidays benefits", "free paid holidays benefits program", "includes paid holidays benefit program", "free paid holidays benefit program", "paid holidays benefit available", "paid holidays benefits available", "employee paid holidays benefits program", "our paid holidays benefit", "with paid holidays benefit", "paid holidays\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("paid holidays benefit.").must).toEqual(onlySql);
  expect(post("paid  holidays benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
