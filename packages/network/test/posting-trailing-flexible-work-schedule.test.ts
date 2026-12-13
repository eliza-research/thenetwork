import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flexible work schedule", "flexible working hours", "flexible working schedule", "early fridays"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["flexible work hours", "flexible shift", "flexible shifts", "flexible scheduling"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("schedule management").must).toEqual([...onlySql, { skill: "schedule_management", level: 2 }]);
  expect(post("operations planning").must).toEqual([...onlySql, { skill: "operations_planning", level: 2 }]);
  expect(post("staff scheduling").must).toEqual([...onlySql, { skill: "staff_scheduling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
