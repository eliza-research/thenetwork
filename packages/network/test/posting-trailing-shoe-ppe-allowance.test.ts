import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["shoe allowance", "ppe allowance", "safety shoe allowance", "safety shoes provided", "steel toe boot allowance", "ppe stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["shoe stipend", "uniform reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("shoe sales").must).toEqual([...onlySql, { skill: "shoe_sales", level: 2 }]);
  expect(post("ppe training").must).toEqual([...onlySql, { skill: "ppe_training", level: 2 }]);
  expect(post("safety training").must).toEqual([...onlySql, { skill: "safety_training", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
