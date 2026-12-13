import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company shutdown", "company closure", "annual shutdown", "winter shutdown", "winter break", "holiday shutdown"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["holiday closure", "holiday break", "closed on holidays", "closed holidays", "closed on major holidays", "office closed for holidays"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("holiday scheduling").must).toEqual([...onlySql, { skill: "holiday_scheduling", level: 2 }]);
  expect(post("shutdown coordination").must).toEqual([...onlySql, { skill: "shutdown_coordination", level: 2 }]);
  expect(post("closure management").must).toEqual([...onlySql, { skill: "closure_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
