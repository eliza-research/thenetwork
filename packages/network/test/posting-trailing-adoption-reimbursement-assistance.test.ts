import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["adoption reimbursement", "adoption assistance benefit", "adoption benefit", "adoption assistance program", "adoption expenses covered", "adoption support benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["adoption reimbursement program", "adoption benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("adoption services").must).toEqual([...onlySql, { skill: "adoption_services", level: 2 }]);
  expect(post("adoption counseling").must).toEqual([...onlySql, { skill: "adoption_counseling", level: 2 }]);
  expect(post("family services").must).toEqual([...onlySql, { skill: "family_services", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
