import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["language classes", "free language classes", "language courses", "english classes", "spanish classes", "book club"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee resource group", "employee resource groups"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("language instruction").must).toEqual([...onlySql, { skill: "language_instruction", level: 2 }]);
  expect(post("translation").must).toEqual([...onlySql, { skill: "translation", level: 2 }]);
  expect(post("bookkeeping").must).toEqual([...onlySql, { skill: "bookkeeping", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
