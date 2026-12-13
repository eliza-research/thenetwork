import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pet insurance benefit", "pet insurance benefits", "pet insurance coverage", "pet benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["veterinary benefit", "veterinary coverage", "veterinary stipend", "pet insurance program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("veterinary care").must).toEqual([...onlySql, { skill: "veterinary_care", level: 2 }]);
  expect(post("animal husbandry").must).toEqual([...onlySql, { skill: "animal_husbandry", level: 2 }]);
  expect(post("pet sitting").must).toEqual([...onlySql, { skill: "pet_sitting", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
