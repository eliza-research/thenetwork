import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["on-site parking", "onsite parking", "validated parking", "secure parking", "covered parking", "parking provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["parking available", "parking included", "transit pass", "bus pass", "metro pass", "commuter pass"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("parking management").must).toEqual([...onlySql, { skill: "parking_management", level: 2 }]);
  expect(post("transit planning").must).toEqual([...onlySql, { skill: "transit_planning", level: 2 }]);
  expect(post("bus scheduling").must).toEqual([...onlySql, { skill: "bus_scheduling", level: 2 }]);
  expect(post("parking enforcement").must).toEqual([...onlySql, { skill: "parking_enforcement", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
