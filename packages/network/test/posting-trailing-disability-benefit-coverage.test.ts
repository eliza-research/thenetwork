import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["disability benefit", "disability benefits", "disability coverage", "disability benefit program", "std insurance", "ltd insurance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["disability coverage program", "disability benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("disability services").must).toEqual([...onlySql, { skill: "disability_services", level: 2 }]);
  expect(post("accessibility services").must).toEqual([...onlySql, { skill: "accessibility_services", level: 2 }]);
  expect(post("case management").must).toEqual([...onlySql, { skill: "case_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
