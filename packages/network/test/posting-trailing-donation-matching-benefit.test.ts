import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["donation matching benefit", "donation matching benefit program", "donation matching provided benefit", "donation matching allowance benefit", "donation matching stipend benefit", "donation matching coverage benefit", "donation matching perk benefit program", "donation matching access benefit program", "donation matching benefit provided", "employee donation matching benefit", "donation matching benefits", "donation matching benefit included", "donation-matching benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["donation-matching benefit program", "donation matching benefit package", "includes donation matching benefit", "free donation matching benefit", "donation matching benefit-program", "donation-matching benefit-program", "donation matching-benefit", "donation-matching-benefit", "donation matching-benefit program", "donation matching benefit plan", "donation matching benefit offered", "donation matching benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("donation matching benefit.").must).toEqual(onlySql);
  expect(post("donation  matching benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
