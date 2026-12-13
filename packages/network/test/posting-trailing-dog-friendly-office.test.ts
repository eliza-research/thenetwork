import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dog-friendly office", "dog friendly workplace", "bring your dog to work", "office dogs", "dogs welcome", "dog-friendly workplace"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cat-friendly office", "pets welcome"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("dog training").must).toEqual([...onlySql, { skill: "dog_training", level: 2 }]);
  expect(post("office management").must).toEqual([...onlySql, { skill: "office_management", level: 2 }]);
  expect(post("pet care").must).toEqual([...onlySql, { skill: "pet_care", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
