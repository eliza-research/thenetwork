import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coffee machine benefit", "coffee machine benefit program", "coffee machine provided benefit", "coffee machine allowance benefit", "coffee machine stipend benefit", "coffee machine coverage benefit", "coffee machine perk benefit program", "coffee machine access benefit program", "coffee machine benefit provided", "employee coffee machine benefit", "coffee machine benefit program provided", "coffee machine benefits", "coffee machine benefit included", "coffee machine benefit package", "includes coffee machine benefit", "free coffee machine benefit", "coffee machine benefit-program", "coffee-machine benefit-program", "coffee machine benefit plan", "coffee machine benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coffee machine benefits program", "coffee machine-benefit", "coffee-machine benefit", "coffee-machine-benefit", "coffee machine-benefit program", "coffee machine benefits package", "employee coffee machine benefits", "coffee machine benefits included", "coffee-machine benefits", "coffee machine benefits plan", "coffee machine benefits offered", "includes coffee machine benefits", "free coffee machine benefits", "a coffee machine benefit", "the coffee machine benefit", "(coffee machine benefit)", "coffee machine benefit?", "coffee machine benefit:", "coffee machine benefits program provided", "coffee\u2013machine benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coffee machine benefit.").must).toEqual(onlySql);
  expect(post("coffee  machine benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
