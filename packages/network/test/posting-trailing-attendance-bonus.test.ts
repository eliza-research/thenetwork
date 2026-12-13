import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["attendance bonus", "perfect attendance bonus", "safety bonus", "production bonus", "holiday bonus", "christmas bonus"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["longevity bonus", "tenure bonus", "attendance bonuses", "safety bonuses"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("bonus calculation").must).toEqual([...onlySql, { skill: "bonus_calculation", level: 2 }]);
  expect(post("safety management").must).toEqual([...onlySql, { skill: "safety_management", level: 2 }]);
  expect(post("production planning").must).toEqual([...onlySql, { skill: "production_planning", level: 2 }]);
  expect(post("attendance tracking").must).toEqual([...onlySql, { skill: "attendance_tracking", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
