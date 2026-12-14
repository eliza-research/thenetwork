import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["performance bonus benefit", "performance bonus benefit program", "performance bonus provided benefit", "performance bonus allowance benefit", "performance bonus stipend benefit", "performance bonus coverage benefit", "performance bonus perk benefit program", "performance bonus access benefit program", "performance bonus benefit provided", "employee performance bonus benefit", "performance bonus benefits", "performance bonus benefit included", "performance-bonus benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["performance-bonus benefit program", "performance bonus benefit package", "includes performance bonus benefit", "free performance bonus benefit", "performance bonus benefit-program", "performance-bonus benefit-program", "performance bonus-benefit", "performance-bonus-benefit", "performance bonus-benefit program", "performance bonus benefit plan", "performance bonus benefit offered", "performance bonus benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("performance bonus benefit.").must).toEqual(onlySql);
  expect(post("performance  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
