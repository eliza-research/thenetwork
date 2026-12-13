import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["identity protection coverage", "credit monitoring benefit", "identity protection benefit", "credit monitoring service", "identity theft insurance", "credit monitoring provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["identity theft benefit", "credit monitoring coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("identity management").must).toEqual([...onlySql, { skill: "identity_management", level: 2 }]);
  expect(post("credit analysis").must).toEqual([...onlySql, { skill: "credit_analysis", level: 2 }]);
  expect(post("fraud prevention").must).toEqual([...onlySql, { skill: "fraud_prevention", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
