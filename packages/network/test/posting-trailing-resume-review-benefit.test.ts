import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["resume review benefit", "resume review benefit program", "resume review provided benefit", "resume review allowance benefit", "resume review stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["resume review coverage benefit", "resume review perk benefit program", "resume review access benefit program", "resume review benefit provided", "employee resume review benefit", "resume review benefit program provided", "resume review benefits", "resume review benefit included", "resume-review benefit", "resume-review benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("resume review benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["resume review-benefit", "resume-review-benefit", "resume review benefit-program", "resume-review benefit-program", "resume review-benefit program", "resume review benefit package", "includes resume review benefit", "free resume review benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("career coaching").must).toEqual([...onlySql, { skill: "career_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
