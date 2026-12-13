import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["study materials provided", "exam materials provided", "training materials provided", "course materials provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["learning materials provided", "books provided", "textbooks provided", "study materials"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("instructional design").must).toEqual([...onlySql, { skill: "instructional_design", level: 2 }]);
  expect(post("curriculum development").must).toEqual([...onlySql, { skill: "curriculum_development", level: 2 }]);
  expect(post("technical writing").must).toEqual([...onlySql, { skill: "technical_writing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
