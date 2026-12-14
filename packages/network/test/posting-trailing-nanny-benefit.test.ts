import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["nanny benefit", "nanny benefit program", "nanny provided benefit", "nanny allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["nanny stipend benefit", "nanny coverage benefit", "nanny perk benefit program", "nanny access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up variants", () => {
  for (const tail of ["nanny benefits", "nanny benefit included", "nanny benefit provided", "employee nanny benefit", "nanny benefit program provided", "nanny-benefit", "nanny benefit."]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
