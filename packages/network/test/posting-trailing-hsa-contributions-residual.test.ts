import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hsa contributions", "healthcare fsa", "fsa contributions", "employer hsa contributions"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hsa funding", "employer fsa contribution", "health care fsa", "employer fsa contributions"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("benefits consulting").must).toEqual([...onlySql, { skill: "benefits_consulting", level: 2 }]);
  expect(post("payroll administration").must).toEqual([...onlySql, { skill: "payroll_administration", level: 2 }]);
  expect(post("tax preparation").must).toEqual([...onlySql, { skill: "tax_preparation", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
