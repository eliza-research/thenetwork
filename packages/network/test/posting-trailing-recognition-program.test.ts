import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["recognition program", "employee recognition program", "peer recognition awards", "service awards", "years of service award", "employee of the month"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["team recognition program", "service award"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee of the quarter", "employee of the year", "employee appreciation program", "appreciation awards", "monthly recognition", "quarterly recognition"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("facial recognition").must).toEqual([...onlySql, { skill: "facial_recognition", level: 2 }]);
  expect(post("award management").must).toEqual([...onlySql, { skill: "award_management", level: 2 }]);
  expect(post("recognition systems").must).toEqual([...onlySql, { skill: "recognition_systems", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
