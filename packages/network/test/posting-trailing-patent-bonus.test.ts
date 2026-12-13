import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["patent bonus", "invention bonus", "patent award", "innovation incentive", "patent filing bonus", "invention award"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["patent incentive", "innovation bonus"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["patent bonuses", "invention bonuses", "innovation bonuses", "patent filing award", "patent filing incentive"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("patent prosecution").must).toEqual([...onlySql, { skill: "patent_prosecution", level: 2 }]);
  expect(post("patent drafting").must).toEqual([...onlySql, { skill: "patent_drafting", level: 2 }]);
  expect(post("invention disclosure").must).toEqual([...onlySql, { skill: "invention_disclosure", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
