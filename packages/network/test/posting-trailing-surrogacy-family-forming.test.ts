import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["surrogacy benefit", "surrogacy assistance", "family-forming benefits", "family forming assistance", "fertility coverage", "surrogacy reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["family-forming benefit", "fertility reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["fertility benefits", "fertility benefit", "family-forming coverage", "family-forming reimbursement", "surrogacy benefits", "family building benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fertility counseling").must).toEqual([...onlySql, { skill: "fertility_counseling", level: 2 }]);
  expect(post("family services").must).toEqual([...onlySql, { skill: "family_services", level: 2 }]);
  expect(post("surrogacy law").must).toEqual([...onlySql, { skill: "surrogacy_law", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
