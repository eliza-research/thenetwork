import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["elder-care benefits", "elder care assistance", "senior care benefit", "caregiver benefit", "caregiver support program", "backup elder care"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["elder-care support", "caregiver leave benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["eldercare benefits", "senior care benefits", "caregiver benefits", "senior-care benefit", "caregiver leave", "backup senior care", "backup care"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("elder care coordination").must).toEqual([...onlySql, { skill: "elder_care_coordination", level: 2 }]);
  expect(post("senior care management").must).toEqual([...onlySql, { skill: "senior_care_management", level: 2 }]);
  expect(post("caregiver training").must).toEqual([...onlySql, { skill: "caregiver_training", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
