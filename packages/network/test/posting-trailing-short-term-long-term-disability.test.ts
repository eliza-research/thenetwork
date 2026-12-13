import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["short-term disability", "long-term disability", "short term disability insurance", "long term disability benefits", "supplemental insurance", "voluntary benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["short-term disability benefits", "long-term disability insurance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("disability services").must).toEqual([...onlySql, { skill: "disability_services", level: 2 }]);
  expect(post("insurance claims").must).toEqual([...onlySql, { skill: "insurance_claims", level: 2 }]);
  expect(post("benefits administration").must).toEqual([...onlySql, { skill: "benefits_administration", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
