import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["caregiver stipend", "caregiver stipends", "eldercare stipend", "elder care stipend", "caregiving stipend", "caregiver allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["eldercare allowance", "elder care allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("caregiver training").must).toEqual([...onlySql, { skill: "caregiver_training", level: 2 }]);
  expect(post("home health care").must).toEqual([...onlySql, { skill: "home_health_care", level: 2 }]);
  expect(post("senior services").must).toEqual([...onlySql, { skill: "senior_services", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
