import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["furniture allowance benefit", "furniture allowance benefit program", "home furniture allowance benefit", "furniture stipend benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["furniture allowance provided benefit", "office furniture allowance benefit", "furniture budget benefit program", "furniture allowance coverage benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up form", () => {
  expect(post("furniture allowance stipend benefit").must, "furniture allowance stipend benefit").toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("interior design").must).toEqual([...onlySql, { skill: "interior_design", level: 2 }]);
  expect(post("vendor management").must).toEqual([...onlySql, { skill: "vendor_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
