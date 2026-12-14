import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["credit score benefit", "credit score benefit program", "credit score provided benefit", "credit score allowance benefit", "credit score stipend benefit", "credit score coverage benefit", "credit score perk benefit program", "credit score access benefit program", "credit score benefit provided", "employee credit score benefit", "credit score benefit program provided", "credit score benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["credit score benefit included", "credit-score benefit", "credit-score benefit program", "credit score benefit package", "includes credit score benefit", "free credit score benefit", "credit score benefit-program", "credit-score benefit-program", "credit score-benefit", "credit-score-benefit", "credit score-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("credit score benefit.").must).toEqual(onlySql);
  expect(post("credit  score benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("credit analysis").must).toEqual([...onlySql, { skill: "credit_analysis", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
