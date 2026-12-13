import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal allowance", "lunch stipend", "lunch allowance", "food allowance", "vacation stipend", "travel benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["flight benefit", "flight benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("meal planning").must).toEqual([...onlySql, { skill: "meal_planning", level: 2 }]);
  expect(post("travel coordination").must).toEqual([...onlySql, { skill: "travel_coordination", level: 2 }]);
  expect(post("flight operations").must).toEqual([...onlySql, { skill: "flight_operations", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
