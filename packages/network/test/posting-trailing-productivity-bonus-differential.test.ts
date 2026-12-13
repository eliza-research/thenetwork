import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["productivity bonus", "productivity bonuses", "night shift differential", "evening shift differential"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["overnight shift differential", "evening differential", "overnight differential", "productivity incentive"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("productivity analysis").must).toEqual([...onlySql, { skill: "productivity_analysis", level: 2 }]);
  expect(post("shift management").must).toEqual([...onlySql, { skill: "shift_management", level: 2 }]);
  expect(post("labor planning").must).toEqual([...onlySql, { skill: "labor_planning", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
