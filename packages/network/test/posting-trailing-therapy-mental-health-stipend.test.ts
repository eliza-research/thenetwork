import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["therapy benefit", "mental health stipend", "therapy stipend", "counseling benefit", "therapy coverage", "mental health coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["counseling stipend", "counseling coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("therapy services").must).toEqual([...onlySql, { skill: "therapy_services", level: 2 }]);
  expect(post("mental health counseling").must).toEqual([...onlySql, { skill: "mental_health_counseling", level: 2 }]);
  expect(post("counseling experience").must).toEqual([...onlySql, { skill: "counseling_experience", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
