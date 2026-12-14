import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["food allowance benefit", "food allowance benefit program", "food allowance provided benefit", "food allowance allowance benefit", "food allowance stipend benefit", "food allowance coverage benefit", "food allowance perk benefit program", "food allowance access benefit program", "food allowance benefit provided", "employee food allowance benefit", "food allowance benefit program provided", "food allowance benefits", "food allowance benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["food-allowance benefit", "food-allowance benefit program", "food allowance benefit package", "includes food allowance benefit", "free food allowance benefit", "food allowance benefit-program", "food-allowance benefit-program", "food allowance-benefit", "food-allowance-benefit", "food allowance-benefit program", "food allowance benefit plan", "food allowance benefit offered", "food allowance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("food allowance benefit.").must).toEqual(onlySql);
  expect(post("food  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
