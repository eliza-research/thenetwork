import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tax software benefit", "tax software benefit program", "tax software provided benefit", "tax software allowance benefit", "tax software stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tax software coverage benefit", "tax software perk benefit program", "tax software access benefit program", "tax software benefit provided", "employee tax software benefit", "tax software benefit program provided", "tax software benefits", "tax software benefit included", "tax-software benefit", "tax-software benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("tax software benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["tax software-benefit", "tax-software-benefit", "tax software benefit-program", "tax-software benefit-program", "tax software-benefit program", "tax software benefit package", "includes tax software benefit", "free tax software benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("tax preparation").must).toEqual([...onlySql, { skill: "tax_preparation", level: 2 }]);
  expect(post("financial reporting").must).toEqual([...onlySql, { skill: "financial_reporting", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
