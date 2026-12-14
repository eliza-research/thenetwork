import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lawn care benefit", "lawn care benefit program", "lawn care provided benefit", "lawn care allowance benefit", "lawn care stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lawn care coverage benefit", "lawn care perk benefit program", "lawn care access benefit program", "lawn care benefit provided", "employee lawn care benefit", "lawn care benefit program provided", "lawn care benefits", "lawn care benefit included", "lawn-care benefit", "lawn-care benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("lawn care benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("grounds maintenance").must).toEqual([...onlySql, { skill: "grounds_maintenance", level: 2 }]);
  expect(post("property management").must).toEqual([...onlySql, { skill: "property_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
