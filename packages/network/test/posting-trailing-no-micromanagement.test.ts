import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["no micromanagement", "micromanagement-free", "no micro-managing", "autonomy-first", "high-autonomy role", "trust-based management"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["high autonomy", "trust-based culture"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["no micromanaging", "no micro-management", "high-autonomy culture", "high-autonomy workplace"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("autonomous systems").must).toEqual([...onlySql, { skill: "autonomous_systems", level: 2 }]);
  expect(post("management consulting").must).toEqual([...onlySql, { skill: "management_consulting", level: 2 }]);
  expect(post("team leadership").must).toEqual([...onlySql, { skill: "team_leadership", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
