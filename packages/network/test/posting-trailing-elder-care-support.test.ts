import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["elder care benefit program provided", "eldercare benefit program provided", "elder care support benefit program", "elder care assistance benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["senior care benefit program provided", "elder care navigation benefit", "elder care stipend benefit program", "elder care coverage benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up form", () => {
  expect(post("elder care benefit").must, "elder care benefit").toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("care coordination").must).toEqual([...onlySql, { skill: "care_coordination", level: 2 }]);
  expect(post("patient education").must).toEqual([...onlySql, { skill: "patient_education", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
