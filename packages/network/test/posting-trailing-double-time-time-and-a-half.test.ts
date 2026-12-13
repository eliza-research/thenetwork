import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["double time", "double-time pay", "double time pay", "time-and-a-half", "time-and-a-half pay", "overtime premium"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["premium pay", "double-time"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("time management").must).toEqual([...onlySql, { skill: "time_management", level: 2 }]);
  expect(post("double entry").must).toEqual([...onlySql, { skill: "double_entry", level: 2 }]);
  expect(post("overtime management").must).toEqual([...onlySql, { skill: "overtime_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
