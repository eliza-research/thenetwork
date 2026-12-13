import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hardship fund", "employee hardship fund", "emergency fund", "emergency assistance fund", "hardship assistance", "employee relief fund"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hardship program", "emergency relief fund"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee emergency fund", "emergency assistance", "hardship relief fund", "emergency hardship fund"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fund accounting").must).toEqual([...onlySql, { skill: "fund_accounting", level: 2 }]);
  expect(post("emergency management").must).toEqual([...onlySql, { skill: "emergency_management", level: 2 }]);
  expect(post("relief coordination").must).toEqual([...onlySql, { skill: "relief_coordination", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
