import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["union position", "non-union position", "nonunion position", "union shop", "at-will employment", "probationary period"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["90-day probationary period", "probationary status", "probation period", "trial period", "introductory period", "union workplace"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("union organizing").must).toEqual([...onlySql, { skill: "union_organizing", level: 2 }]);
  expect(post("union negotiation").must).toEqual([...onlySql, { skill: "union_negotiation", level: 2 }]);
  expect(post("employment law").must).toEqual([...onlySql, { skill: "employment_law", level: 2 }]);
  expect(post("trial preparation").must).toEqual([...onlySql, { skill: "trial_preparation", level: 2 }]);
  expect(post("probation supervision").must).toEqual([...onlySql, { skill: "probation_supervision", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
