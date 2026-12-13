import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["free breakfast", "free dinner", "stocked kitchen", "fully stocked kitchen", "breakfast provided", "daily breakfast provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["stocked pantry", "fully stocked pantry"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["free lunch", "lunch provided", "dinner provided", "free meals"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("breakfast service").must).toEqual([...onlySql, { skill: "breakfast_service", level: 2 }]);
  expect(post("kitchen management").must).toEqual([...onlySql, { skill: "kitchen_management", level: 2 }]);
  expect(post("meal preparation").must).toEqual([...onlySql, { skill: "meal_preparation", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
