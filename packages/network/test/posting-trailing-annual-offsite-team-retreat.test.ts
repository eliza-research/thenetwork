import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["annual offsite", "company offsite", "team offsite", "team retreat", "annual team retreat", "offsite retreat"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["annual off-site", "team retreats"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["team off-site", "company off-site", "annual offsites", "team offsites", "annual retreat", "company retreat"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("retreat planning").must).toEqual([...onlySql, { skill: "retreat_planning", level: 2 }]);
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("offsite coordination").must).toEqual([...onlySql, { skill: "offsite_coordination", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
