import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tuition-free degree", "tuition free degree", "free degree", "tuition-free"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tuition free", "free tuition", "tuition-free program", "free college degree"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("curriculum design").must).toEqual([...onlySql, { skill: "curriculum_design", level: 2 }]);
  expect(post("academic advising").must).toEqual([...onlySql, { skill: "academic_advising", level: 2 }]);
  expect(post("higher education").must).toEqual([...onlySql, { skill: "higher_education", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
