import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["compressed workweek", "compressed work week", "compressed schedule", "alternating fridays off", "every other friday off", "alternating friday off"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fridays off"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("schedule planning").must).toEqual([...onlySql, { skill: "schedule_planning", level: 2 }]);
  expect(post("workforce scheduling").must).toEqual([...onlySql, { skill: "workforce_scheduling", level: 2 }]);
  expect(post("calendar management").must).toEqual([...onlySql, { skill: "calendar_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
