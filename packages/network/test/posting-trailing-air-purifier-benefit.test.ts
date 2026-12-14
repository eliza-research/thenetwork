import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["air purifier benefit", "air purifier benefit program", "air purifier provided benefit", "air purifier allowance benefit", "air purifier stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["air purifier coverage benefit", "air purifier perk benefit program", "air purifier access benefit program", "air purifier benefit provided", "employee air purifier benefit", "air purifier benefit program provided", "air purifier benefits", "air purifier benefit included", "air-purifier benefit", "air-purifier benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("air purifier benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["air purifier-benefit", "air-purifier-benefit", "air purifier benefit-program", "air-purifier benefit-program", "air purifier-benefit program", "air purifier benefit package", "includes air purifier benefit", "free air purifier benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("hvac maintenance").must).toEqual([...onlySql, { skill: "hvac_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
