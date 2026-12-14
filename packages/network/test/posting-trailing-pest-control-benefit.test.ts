import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pest control benefit", "pest control benefit program", "pest control provided benefit", "pest control allowance benefit", "pest control stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pest control coverage benefit", "pest control perk benefit program", "pest control access benefit program", "pest control benefit provided", "employee pest control benefit", "pest control benefit program provided", "pest control benefits", "pest control benefit included", "pest-control benefit", "pest-control benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("pest control benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("property management").must).toEqual([...onlySql, { skill: "property_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
