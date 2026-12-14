import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["annual bonus benefit", "annual bonus benefit program", "annual bonus provided benefit", "annual bonus allowance benefit", "annual bonus stipend benefit", "annual bonus coverage benefit", "annual bonus perk benefit program", "annual bonus access benefit program", "annual bonus benefit provided", "employee annual bonus benefit", "annual bonus benefit program provided", "annual bonus benefits", "annual bonus benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["annual-bonus benefit", "annual-bonus benefit program", "annual bonus benefit package", "includes annual bonus benefit", "free annual bonus benefit", "annual bonus benefit-program", "annual-bonus benefit-program", "annual bonus-benefit", "annual-bonus-benefit", "annual bonus-benefit program", "annual bonus benefit plan", "annual bonus benefit offered", "annual bonus benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("annual bonus benefit.").must).toEqual(onlySql);
  expect(post("annual  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
