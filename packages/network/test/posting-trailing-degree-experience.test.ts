import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing degree-required clause is not a must-have skill", () => {
  for (const tail of ["bachelor's degree required", "master's degree required", "bachelor's degree preferred", "college degree required", "degree required", "phd required", "master degree required", "bachelor degree required"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing experience clause is not a must-have skill", () => {
  for (const tail of ["5+ years experience", "5 years of experience", "3+ years of experience required", "entry level", "senior level", "mid-level", "no experience required", "experience preferred", "five years of experience", "ten years experience"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("experience design").must)
    .toEqual([...onlySql, { skill: "experience_design", level: 2 }]);
  expect(post("degree program management").must)
    .toEqual([...onlySql, { skill: "degree_program_management", level: 2 }]);
  expect(post("senior leadership").must)
    .toEqual([...onlySql, { skill: "senior_leadership", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
