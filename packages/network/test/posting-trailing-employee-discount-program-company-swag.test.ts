import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["employee discount program", "staff discount", "staff discounts", "company swag", "free swag", "swag allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["swag budget", "merch allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("discount pricing").must).toEqual([...onlySql, { skill: "discount_pricing", level: 2 }]);
  expect(post("swag design").must).toEqual([...onlySql, { skill: "swag_design", level: 2 }]);
  expect(post("merchandising").must).toEqual([...onlySql, { skill: "merchandising", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
