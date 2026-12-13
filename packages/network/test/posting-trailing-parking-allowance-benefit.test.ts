import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking allowance", "parking allowances", "parking benefit", "parking benefits", "monthly parking allowance", "monthly parking benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["parking allowance program", "paid parking"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("parking management").must).toEqual([...onlySql, { skill: "parking_management", level: 2 }]);
  expect(post("valet parking").must).toEqual([...onlySql, { skill: "valet_parking", level: 2 }]);
  expect(post("parking enforcement").must).toEqual([...onlySql, { skill: "parking_enforcement", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
