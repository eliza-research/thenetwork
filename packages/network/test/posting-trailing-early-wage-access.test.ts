import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["early wage access", "tips paid daily", "daily tips", "tip sharing"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["on-demand pay", "on demand pay", "weekly tips", "tip payout"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("wage administration").must).toEqual([...onlySql, { skill: "wage_administration", level: 2 }]);
  expect(post("bookkeeping").must).toEqual([...onlySql, { skill: "bookkeeping", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["earned wage access", "earned wage access program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});
