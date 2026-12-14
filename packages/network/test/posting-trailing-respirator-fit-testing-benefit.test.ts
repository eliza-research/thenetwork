import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["respirator fit testing benefit", "respirator fit test benefit program", "respirator testing benefit provided", "fit testing benefit program provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["respirator fit benefit program", "respirator fit testing provided benefit", "respirator program benefit provided", "respirator fit coverage benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up form", () => {
  expect(post("respirator fit testing benefit program").must, "respirator fit testing benefit program").toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("safety training").must).toEqual([...onlySql, { skill: "safety_training", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
