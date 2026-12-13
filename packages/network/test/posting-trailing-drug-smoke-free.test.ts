import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["drug-free workplace", "drug free workplace", "smoke-free workplace", "smoke free environment", "tobacco-free workplace", "alcohol-free workplace"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["nicotine-free workplace", "drug-free environment", "smoke-free facility", "tobacco free campus", "alcohol free environment", "drug free facility"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("drug counseling").must).toEqual([...onlySql, { skill: "drug_counseling", level: 2 }]);
  expect(post("smoking cessation").must).toEqual([...onlySql, { skill: "smoking_cessation", level: 2 }]);
  expect(post("safety management").must).toEqual([...onlySql, { skill: "safety_management", level: 2 }]);
  expect(post("tobacco prevention").must).toEqual([...onlySql, { skill: "tobacco_prevention", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
