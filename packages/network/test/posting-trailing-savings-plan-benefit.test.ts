import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["savings plan benefit", "savings plan benefit program", "savings plan provided benefit", "savings plan allowance benefit", "savings plan stipend benefit", "savings plan coverage benefit", "savings plan perk benefit program", "savings plan access benefit program", "savings plan benefit provided", "employee savings plan benefit", "savings plan benefit program provided", "savings plan benefits", "savings plan benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["savings-plan benefit", "savings-plan benefit program", "savings plan benefit package", "includes savings plan benefit", "free savings plan benefit", "savings plan benefit-program", "savings-plan benefit-program", "savings plan-benefit", "savings-plan-benefit", "savings plan-benefit program", "savings plan benefit plan", "savings plan benefit offered", "savings plan benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("savings plan benefit.").must).toEqual(onlySql);
  expect(post("savings  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
