import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["shift premium", "weekend premium", "night premium", "holiday premium", "evening shift premium", "night shift premium"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["weekend shift premium", "weekend pay"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("shift management").must).toEqual([...onlySql, { skill: "shift_management", level: 2 }]);
  expect(post("night operations").must).toEqual([...onlySql, { skill: "night_operations", level: 2 }]);
  expect(post("weekend events").must).toEqual([...onlySql, { skill: "weekend_events", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
