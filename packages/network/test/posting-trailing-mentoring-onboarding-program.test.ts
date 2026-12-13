import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mentoring program", "mentoring programs", "onboarding program", "onboarding programs", "leadership program", "leadership programs"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mentoring program benefit", "onboarding program support"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("program management").must).toEqual([...onlySql, { skill: "program_management", level: 2 }]);
  expect(post("team leadership").must).toEqual([...onlySql, { skill: "team_leadership", level: 2 }]);
  expect(post("employee training").must).toEqual([...onlySql, { skill: "employee_training", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
