import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dress code", "casual dress", "no dress code", "casual fridays"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dress-down fridays", "dress down fridays", "smart casual", "casual work environment"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fashion styling").must).toEqual([...onlySql, { skill: "fashion_styling", level: 2 }]);
  expect(post("wardrobe consulting").must).toEqual([...onlySql, { skill: "wardrobe_consulting", level: 2 }]);
  expect(post("retail merchandising").must).toEqual([...onlySql, { skill: "retail_merchandising", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
