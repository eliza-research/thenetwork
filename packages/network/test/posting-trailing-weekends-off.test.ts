import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["weekends off", "no weekends", "no nights", "weekdays only", "closed on weekends", "closed sundays"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["40 hours per week", "minimum 30 hours per week", "guaranteed 40 hours", "8 hour shifts", "12 hour shifts", "overtime after 40 hours"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("weekend scheduling").must).toEqual([...onlySql, { skill: "weekend_scheduling", level: 2 }]);
  expect(post("hours tracking").must).toEqual([...onlySql, { skill: "hours_tracking", level: 2 }]);
  expect(post("shift scheduling").must).toEqual([...onlySql, { skill: "shift_scheduling", level: 2 }]);
  expect(post("overtime management").must).toEqual([...onlySql, { skill: "overtime_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
