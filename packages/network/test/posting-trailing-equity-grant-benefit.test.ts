import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equity grant benefit", "equity grant benefit program", "equity grant provided benefit", "equity grant allowance benefit", "equity grant stipend benefit", "equity grant coverage benefit", "equity grant perk benefit program", "equity grant access benefit program", "equity grant benefit provided", "employee equity grant benefit", "equity grant benefit program provided", "equity grant benefits", "equity grant benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["equity-grant benefit", "equity-grant benefit program", "equity grant benefit package", "includes equity grant benefit", "free equity grant benefit", "equity grant benefit-program", "equity-grant benefit-program", "equity grant-benefit", "equity-grant-benefit", "equity grant-benefit program", "equity grant benefit plan", "equity grant benefit offered", "equity grant benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("equity grant benefit.").must).toEqual(onlySql);
  expect(post("equity  grant benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
