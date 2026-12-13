import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["no travel", "no travel required", "no on-call", "no on call", "no overtime", "no overtime required"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["travel not required", "on-call not required", "no overnight travel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("overtime management").must).toEqual([...onlySql, { skill: "overtime_management", level: 2 }]);
  expect(post("on-call scheduling").must).toEqual([...onlySql, { skill: "on_call_scheduling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
