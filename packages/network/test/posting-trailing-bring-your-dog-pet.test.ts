import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bring your dog", "bring your pet", "bring your pet to work", "dogs allowed"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pets allowed", "bring your dog to the office", "bring your pet to the office", "dogs allowed in office"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("dog training").must).toEqual([...onlySql, { skill: "dog_training", level: 2 }]);
  expect(post("pet grooming").must).toEqual([...onlySql, { skill: "pet_grooming", level: 2 }]);
  expect(post("animal care").must).toEqual([...onlySql, { skill: "animal_care", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
