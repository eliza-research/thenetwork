import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pension plan benefit", "pension plan benefit program", "pension plan provided benefit", "pension plan allowance benefit", "pension plan stipend benefit", "pension plan coverage benefit", "pension plan perk benefit program", "pension plan access benefit program", "pension plan benefit provided", "employee pension plan benefit", "pension plan benefit program provided", "pension plan benefits", "pension plan benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pension-plan benefit", "pension-plan benefit program", "pension plan benefit package", "includes pension plan benefit", "free pension plan benefit", "pension plan benefit-program", "pension-plan benefit-program", "pension plan-benefit", "pension-plan-benefit", "pension plan-benefit program", "pension plan benefit plan", "pension plan benefit offered", "pension plan benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pension plan benefit.").must).toEqual(onlySql);
  expect(post("pension  plan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
