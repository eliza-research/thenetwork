import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["profit sharing benefit", "profit sharing benefit program", "profit sharing provided benefit", "profit sharing allowance benefit", "profit sharing stipend benefit", "profit sharing coverage benefit", "profit sharing perk benefit program", "profit sharing access benefit program", "profit sharing benefit provided", "employee profit sharing benefit", "profit sharing benefit program provided", "profit sharing benefits", "profit sharing benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["profit-sharing benefit", "profit-sharing benefit program", "profit sharing benefit package", "includes profit sharing benefit", "free profit sharing benefit", "profit sharing benefit-program", "profit-sharing benefit-program", "profit sharing-benefit", "profit-sharing-benefit", "profit sharing-benefit program", "profit sharing benefit plan", "profit sharing benefit offered", "profit sharing benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("profit sharing benefit.").must).toEqual(onlySql);
  expect(post("profit  sharing benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
