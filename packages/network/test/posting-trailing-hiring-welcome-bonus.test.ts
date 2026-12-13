import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hiring bonus", "hiring bonuses", "welcome bonus", "welcome bonuses", "new hire bonus", "new-hire bonus"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["new hire bonuses", "welcome bonus program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("candidate sourcing").must).toEqual([...onlySql, { skill: "candidate_sourcing", level: 2 }]);
  expect(post("talent acquisition").must).toEqual([...onlySql, { skill: "talent_acquisition", level: 2 }]);
  expect(post("interview scheduling").must).toEqual([...onlySql, { skill: "interview_scheduling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
