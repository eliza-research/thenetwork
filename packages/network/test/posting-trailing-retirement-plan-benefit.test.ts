import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["retirement plan benefit", "retirement plan benefit program", "retirement plan provided benefit", "retirement plan allowance benefit", "retirement plan stipend benefit", "retirement plan coverage benefit", "retirement plan perk benefit program", "retirement plan access benefit program", "retirement plan benefit provided", "employee retirement plan benefit", "retirement plan benefit program provided", "retirement plan benefits", "retirement plan benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["retirement-plan benefit", "retirement-plan benefit program", "retirement plan benefit package", "includes retirement plan benefit", "free retirement plan benefit", "retirement plan benefit-program", "retirement-plan benefit-program", "retirement plan-benefit", "retirement-plan-benefit", "retirement plan-benefit program", "retirement plan benefit plan", "retirement plan benefit offered", "retirement plan benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("retirement plan benefit.").must).toEqual(onlySql);
  expect(post("retirement  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
