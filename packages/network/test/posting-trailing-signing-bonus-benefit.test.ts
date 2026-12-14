import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["signing bonus benefit", "signing bonus benefit program", "signing bonus provided benefit", "signing bonus allowance benefit", "signing bonus stipend benefit", "signing bonus coverage benefit", "signing bonus perk benefit program", "signing bonus access benefit program", "signing bonus benefit provided", "employee signing bonus benefit", "signing bonus benefit program provided", "signing bonus benefits", "signing bonus benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["signing-bonus benefit", "signing-bonus benefit program", "signing bonus benefit package", "includes signing bonus benefit", "free signing bonus benefit", "signing bonus benefit-program", "signing-bonus benefit-program", "signing bonus-benefit", "signing-bonus-benefit", "signing bonus-benefit program", "signing bonus benefit plan", "signing bonus benefit offered", "signing bonus benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("signing bonus benefit.").must).toEqual(onlySql);
  expect(post("signing  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
