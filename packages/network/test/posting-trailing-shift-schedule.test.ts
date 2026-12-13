import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing shift clause is not a must-have skill", () => {
  for (const tail of ["night shift", "day shift", "swing shift", "graveyard shift", "rotating shifts", "weekend shifts", "holiday shifts", "night shifts", "day shifts", "evening shifts"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing schedule clause is not a must-have skill", () => {
  for (const tail of ["flexible hours", "four-day work week", "4-day work week", "monday to friday", "on-call required"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("shift planning").must)
    .toEqual([...onlySql, { skill: "shift_planning", level: 2 }]);
  expect(post("shift scheduling").must)
    .toEqual([...onlySql, { skill: "shift_scheduling", level: 2 }]);
  expect(post("holiday planning").must)
    .toEqual([...onlySql, { skill: "holiday_planning", level: 2 }]);
  expect(post("flexible scheduling").must)
    .toEqual([...onlySql, { skill: "flexible_scheduling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
