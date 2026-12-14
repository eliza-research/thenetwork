import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lunch stipend benefit", "lunch stipend benefit program", "lunch stipend provided benefit", "lunch stipend allowance benefit", "lunch stipend stipend benefit", "lunch stipend coverage benefit", "lunch stipend perk benefit program", "lunch stipend access benefit program", "lunch stipend benefit provided", "employee lunch stipend benefit", "lunch stipend benefit program provided", "lunch stipend benefits", "lunch stipend benefit included", "lunch stipend benefit package", "includes lunch stipend benefit", "free lunch stipend benefit", "lunch stipend benefit-program", "lunch-stipend benefit-program", "lunch stipend benefit plan", "lunch stipend benefit offered", "lunch stipend benefits program", "lunch stipend-benefit", "lunch-stipend benefit", "lunch-stipend-benefit", "lunch stipend-benefit program", "lunch stipend benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee lunch stipend benefits", "lunch stipend benefits included", "lunch-stipend benefits", "lunch stipend benefits plan", "lunch stipend benefits offered", "includes lunch stipend benefits", "free lunch stipend benefits", "a lunch stipend benefit", "the lunch stipend benefit", "(lunch stipend benefit)", "lunch stipend benefit?", "lunch stipend benefit:", "lunch stipend benefits program provided", "lunch\u2013stipend benefit", "a lunch stipend benefits", "the lunch stipend benefits", "free lunch stipend benefits program", "includes lunch stipend benefit program", "free lunch stipend benefit program", "lunch stipend benefit available", "lunch stipend benefits available", "employee lunch stipend benefits program", "our lunch stipend benefit", "with lunch stipend benefit", "lunch stipend\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lunch stipend benefit.").must).toEqual(onlySql);
  expect(post("lunch  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
