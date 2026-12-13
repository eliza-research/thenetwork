import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["time-and-a-half rate", "time-and-a-half overtime", "paid time-and-a-half", "time-and-a-half premium"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["time-and-a-half hours", "time-and-a-half wages", "time-and-a-half earnings", "time-and-a-half differential"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("workforce scheduling").must).toEqual([...onlySql, { skill: "workforce_scheduling", level: 2 }]);
  expect(post("shift planning").must).toEqual([...onlySql, { skill: "shift_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["time-and-a-half pay", "time-and-a-half"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});
