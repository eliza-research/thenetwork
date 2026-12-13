import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["top-tier benefits", "premium benefits", "outstanding benefits", "exceptional benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["first-class benefits", "world-class benefits", "robust benefits", "rich benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("benefits administration").must).toEqual([...onlySql, { skill: "benefits_administration", level: 2 }]);
  expect(post("compensation analysis").must).toEqual([...onlySql, { skill: "compensation_analysis", level: 2 }]);
  expect(post("hr consulting").must).toEqual([...onlySql, { skill: "hr_consulting", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
