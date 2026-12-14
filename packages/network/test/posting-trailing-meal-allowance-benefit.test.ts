import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal allowance benefit", "meal allowance benefit program", "meal allowance provided benefit", "meal allowance allowance benefit", "meal allowance stipend benefit", "meal allowance coverage benefit", "meal allowance perk benefit program", "meal allowance access benefit program", "meal allowance benefit provided", "employee meal allowance benefit", "meal allowance benefit program provided", "meal allowance benefits", "meal allowance benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meal-allowance benefit", "meal-allowance benefit program", "meal allowance benefit package", "includes meal allowance benefit", "free meal allowance benefit", "meal allowance benefit-program", "meal-allowance benefit-program", "meal allowance-benefit", "meal-allowance-benefit", "meal allowance-benefit program", "meal allowance benefit plan", "meal allowance benefit offered", "meal allowance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal allowance benefit.").must).toEqual(onlySql);
  expect(post("meal  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
