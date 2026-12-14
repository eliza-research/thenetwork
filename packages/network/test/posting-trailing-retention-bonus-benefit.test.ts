import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["retention bonus benefit", "retention bonus benefit program", "retention bonus provided benefit", "retention bonus allowance benefit", "retention bonus stipend benefit", "retention bonus coverage benefit", "retention bonus perk benefit program", "retention bonus access benefit program", "retention bonus benefit provided", "employee retention bonus benefit", "retention bonus benefit program provided", "retention bonus benefits", "retention bonus benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["retention-bonus benefit", "retention-bonus benefit program", "retention bonus benefit package", "includes retention bonus benefit", "free retention bonus benefit", "retention bonus benefit-program", "retention-bonus benefit-program", "retention bonus-benefit", "retention-bonus-benefit", "retention bonus-benefit program", "retention bonus benefit plan", "retention bonus benefit offered", "retention bonus benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("retention bonus benefit.").must).toEqual(onlySql);
  expect(post("retention  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
