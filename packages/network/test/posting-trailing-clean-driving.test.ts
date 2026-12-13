import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["clean driving record", "valid auto insurance", "proof of insurance", "proof of auto insurance", "driving record required", "insurable driving record"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mvr check"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("driver training").must).toEqual([...onlySql, { skill: "driver_training", level: 2 }]);
  expect(post("insurance verification").must).toEqual([...onlySql, { skill: "insurance_verification", level: 2 }]);
  expect(post("driving instruction").must).toEqual([...onlySql, { skill: "driving_instruction", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
