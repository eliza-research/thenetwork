import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["business casual attire", "business-casual dress code", "business casual", "casual attire", "relaxed dress code", "professional attire"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["scrubs provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fashion styling").must).toEqual([...onlySql, { skill: "fashion_styling", level: 2 }]);
  expect(post("uniform design").must).toEqual([...onlySql, { skill: "uniform_design", level: 2 }]);
  expect(post("dress code enforcement").must).toEqual([...onlySql, { skill: "dress_code_enforcement", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
