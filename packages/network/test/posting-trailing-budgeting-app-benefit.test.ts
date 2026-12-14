import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["budgeting app benefit", "budgeting app benefit program", "budgeting app provided benefit", "budgeting app allowance benefit", "budgeting app stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["budgeting app coverage benefit", "budgeting app perk benefit program", "budgeting app access benefit program", "budgeting app benefit provided", "employee budgeting app benefit", "budgeting app benefit program provided", "budgeting app benefits", "budgeting app benefit included", "budgeting-app benefit", "budgeting-app benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("budgeting app benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["budgeting app-benefit", "budgeting-app-benefit", "budgeting app benefit-program", "budgeting-app benefit-program", "budgeting app-benefit program", "budgeting app benefit package", "includes budgeting app benefit", "free budgeting app benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("financial reporting").must).toEqual([...onlySql, { skill: "financial_reporting", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
