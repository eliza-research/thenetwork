import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["podcast studio benefit", "podcast studio benefit program", "podcast studio provided benefit", "podcast studio allowance benefit", "podcast studio stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["podcast studio coverage benefit", "podcast studio perk benefit program", "podcast studio access benefit program", "podcast studio benefit provided", "employee podcast studio benefit", "podcast studio benefit program provided", "podcast studio benefits", "podcast studio benefit included", "podcast-studio benefit", "podcast-studio benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("podcast studio benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("audio production").must).toEqual([...onlySql, { skill: "audio_production", level: 2 }]);
  expect(post("content creation").must).toEqual([...onlySql, { skill: "content_creation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
