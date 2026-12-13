import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["exempt position", "non-exempt position", "salaried position", "hourly position", "commission only", "salary plus commission"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["paid bi-weekly", "biweekly pay", "paid monthly", "direct deposit", "tips included", "prevailing wage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("commission sales").must).toEqual([...onlySql, { skill: "commission_sales", level: 2 }]);
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("direct deposit setup").must).toEqual([...onlySql, { skill: "direct_deposit_setup", level: 2 }]);
  expect(post("wage analysis").must).toEqual([...onlySql, { skill: "wage_analysis", level: 2 }]);
  expect(post("salary negotiation").must).toEqual([...onlySql, { skill: "salary_negotiation", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
