import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["second chance employer", "second-chance hiring", "fair chance employer", "fair-chance hiring", "felon friendly", "felon-friendly employer"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["background friendly"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("reentry services").must).toEqual([...onlySql, { skill: "reentry_services", level: 2 }]);
  expect(post("hiring management").must).toEqual([...onlySql, { skill: "hiring_management", level: 2 }]);
  expect(post("candidate screening").must).toEqual([...onlySql, { skill: "candidate_screening", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
