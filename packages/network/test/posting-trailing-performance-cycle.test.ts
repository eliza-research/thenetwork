import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["annual performance reviews", "annual performance review", "performance review cycle", "annual review", "merit increases", "merit pay"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["annual raises", "annual salary review", "annual pay increases", "cost of living adjustment", "cost-of-living adjustment", "salary review cycle"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("performance management").must).toEqual([...onlySql, { skill: "performance_management", level: 2 }]);
  expect(post("compensation analysis").must).toEqual([...onlySql, { skill: "compensation_analysis", level: 2 }]);
  expect(post("salary benchmarking").must).toEqual([...onlySql, { skill: "salary_benchmarking", level: 2 }]);
  expect(post("merit evaluation").must).toEqual([...onlySql, { skill: "merit_evaluation", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
