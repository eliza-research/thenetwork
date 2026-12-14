import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lunch allowance benefit", "lunch allowance benefit program", "lunch allowance provided benefit", "lunch allowance allowance benefit", "lunch allowance stipend benefit", "lunch allowance coverage benefit", "lunch allowance perk benefit program", "lunch allowance access benefit program", "lunch allowance benefit provided", "employee lunch allowance benefit", "lunch allowance benefit program provided", "lunch allowance benefits", "lunch allowance benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lunch-allowance benefit", "lunch-allowance benefit program", "lunch allowance benefit package", "includes lunch allowance benefit", "free lunch allowance benefit", "lunch allowance benefit-program", "lunch-allowance benefit-program", "lunch allowance-benefit", "lunch-allowance-benefit", "lunch allowance-benefit program", "lunch allowance benefit plan", "lunch allowance benefit offered", "lunch allowance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lunch allowance benefit.").must).toEqual(onlySql);
  expect(post("lunch  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
