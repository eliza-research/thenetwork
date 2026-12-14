import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["treadmill desk benefit", "treadmill desk provided benefit", "walking desk benefit program", "treadmill desk benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["standing treadmill desk benefit", "treadmill workstation benefit", "walking workstation benefit program", "treadmill desk access benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up form", () => {
  expect(post("walking desk benefit").must, "walking desk benefit").toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("ergonomics assessment").must).toEqual([...onlySql, { skill: "ergonomics_assessment", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
