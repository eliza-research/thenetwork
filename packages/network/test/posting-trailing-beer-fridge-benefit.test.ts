import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["beer fridge benefit", "beer fridge benefit program", "beer fridge provided benefit", "beer fridge allowance benefit", "beer fridge stipend benefit", "beer fridge coverage benefit", "beer fridge perk benefit program", "beer fridge access benefit program", "beer fridge benefit provided", "employee beer fridge benefit", "beer fridge benefit program provided", "beer fridge benefits", "beer fridge benefit included", "beer fridge benefit package", "includes beer fridge benefit", "free beer fridge benefit", "beer fridge benefit-program", "beer-fridge benefit-program", "beer fridge benefit plan", "beer fridge benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["beer fridge benefits program", "beer fridge-benefit", "beer-fridge benefit", "beer-fridge-benefit", "beer fridge-benefit program", "beer fridge benefits package", "employee beer fridge benefits", "beer fridge benefits included", "beer-fridge benefits", "beer fridge benefits plan", "beer fridge benefits offered", "includes beer fridge benefits", "free beer fridge benefits", "a beer fridge benefit", "the beer fridge benefit", "(beer fridge benefit)", "beer fridge benefit?", "beer fridge benefit:", "beer fridge benefits program provided", "beer\u2013fridge benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("beer fridge benefit.").must).toEqual(onlySql);
  expect(post("beer  fridge benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
