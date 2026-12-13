import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pet stipend", "pet care stipend", "pet benefit", "pet sitting benefit", "pet care benefit", "dog walking benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pet allowance", "pet care allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("pet care").must).toEqual([...onlySql, { skill: "pet_care", level: 2 }]);
  expect(post("dog walking").must).toEqual([...onlySql, { skill: "dog_walking", level: 2 }]);
  expect(post("pet grooming").must).toEqual([...onlySql, { skill: "pet_grooming", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
