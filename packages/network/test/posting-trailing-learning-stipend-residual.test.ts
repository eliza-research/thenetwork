import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["learning stipend", "education benefit", "education benefits", "professional development stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["books allowance", "books stipend", "professional development budget", "professional development allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("learning design").must).toEqual([...onlySql, { skill: "learning_design", level: 2 }]);
  expect(post("education consulting").must).toEqual([...onlySql, { skill: "education_consulting", level: 2 }]);
  expect(post("library services").must).toEqual([...onlySql, { skill: "library_services", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
