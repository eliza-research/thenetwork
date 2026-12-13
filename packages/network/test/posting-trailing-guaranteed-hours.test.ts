import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["guaranteed hours", "guaranteed minimum hours", "guaranteed full-time hours", "guaranteed weekly hours", "full-time hours guaranteed", "minimum hours guaranteed"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["guaranteed 40 weekly hours", "guaranteed part-time hours"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("workforce planning").must).toEqual([...onlySql, { skill: "workforce_planning", level: 2 }]);
  expect(post("labor forecasting").must).toEqual([...onlySql, { skill: "labor_forecasting", level: 2 }]);
  expect(post("staff scheduling").must).toEqual([...onlySql, { skill: "staff_scheduling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
