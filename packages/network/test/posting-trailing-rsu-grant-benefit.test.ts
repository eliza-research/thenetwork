import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rsu grant benefit", "rsu grant benefit program", "rsu grant provided benefit", "rsu grant allowance benefit", "rsu grant stipend benefit", "rsu grant coverage benefit", "rsu grant perk benefit program", "rsu grant access benefit program", "rsu grant benefit provided", "employee rsu grant benefit", "rsu grant benefit program provided", "rsu grant benefits", "rsu grant benefit included", "rsu grant benefit package", "includes rsu grant benefit", "free rsu grant benefit", "rsu grant benefit-program", "rsu-grant benefit-program", "rsu grant benefit plan", "rsu grant benefit offered", "rsu grant benefits program", "rsu grant-benefit", "rsu-grant benefit", "rsu-grant-benefit", "rsu grant-benefit program", "rsu grant benefits package", "employee rsu grant benefits", "rsu grant benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rsu-grant benefits", "rsu grant benefits plan", "rsu grant benefits offered", "includes rsu grant benefits", "free rsu grant benefits", "a rsu grant benefit", "the rsu grant benefit", "(rsu grant benefit)", "rsu grant benefit?", "rsu grant benefit:", "rsu grant benefits program provided", "rsu\u2013grant benefit", "a rsu grant benefits", "the rsu grant benefits", "free rsu grant benefits program", "includes rsu grant benefit program", "free rsu grant benefit program", "rsu grant benefit available", "rsu grant benefits available", "employee rsu grant benefits program", "our rsu grant benefit", "with rsu grant benefit", "rsu grant\u2013benefit", "rsu grant benefit for employees", "rsu grant benefits for employees", "rsu grant benefit for all employees", "rsu grant benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rsu grant benefit.").must).toEqual(onlySql);
  expect(post("rsu  grant benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
