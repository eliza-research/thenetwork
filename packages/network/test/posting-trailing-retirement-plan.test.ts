import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["retirement plan", "retirement benefits", "retirement savings plan", "company retirement plan", "employer match", "company match"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["401k employer match"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("retirement planning").must).toEqual([...onlySql, { skill: "retirement_planning", level: 2 }]);
  expect(post("benefits administration").must).toEqual([...onlySql, { skill: "benefits_administration", level: 2 }]);
  expect(post("plan administration").must).toEqual([...onlySql, { skill: "plan_administration", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
