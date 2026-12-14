import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["test prep benefit", "test prep benefit program", "test prep provided benefit", "test prep allowance benefit", "test prep stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["test prep coverage benefit", "test prep perk benefit program", "test prep access benefit program", "test prep benefit provided", "employee test prep benefit", "test prep benefit program provided", "test prep benefits", "test prep benefit included", "test-prep benefit", "test-prep benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("test prep benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("student tutoring").must).toEqual([...onlySql, { skill: "student_tutoring", level: 2 }]);
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
