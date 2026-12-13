import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ai stipend", "ai subscription", "ai tools stipend", "chatgpt subscription", "chatgpt plus subscription", "copilot subscription"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["claude subscription", "ai stipends"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("machine learning").must).toEqual([...onlySql, { skill: "machine_learning", level: 2 }]);
  expect(post("prompt engineering").must).toEqual([...onlySql, { skill: "prompt_engineering", level: 2 }]);
  expect(post("data analysis").must).toEqual([...onlySql, { skill: "data_analysis", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
