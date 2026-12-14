import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["smoothie bar benefit", "smoothie bar benefit program", "smoothie bar provided benefit", "smoothie bar allowance benefit", "smoothie bar stipend benefit", "smoothie bar coverage benefit", "smoothie bar perk benefit program", "smoothie bar access benefit program", "smoothie bar benefit provided", "employee smoothie bar benefit", "smoothie bar benefit program provided", "smoothie bar benefits", "smoothie bar benefit included", "smoothie bar benefit package", "includes smoothie bar benefit", "free smoothie bar benefit", "smoothie bar benefit-program", "smoothie-bar benefit-program", "smoothie bar benefit plan", "smoothie bar benefit offered", "smoothie bar benefits program", "smoothie bar-benefit", "smoothie-bar benefit", "smoothie-bar-benefit", "smoothie bar-benefit program", "smoothie bar benefits package", "employee smoothie bar benefits", "smoothie bar benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["smoothie-bar benefits", "smoothie bar benefits plan", "smoothie bar benefits offered", "includes smoothie bar benefits", "free smoothie bar benefits", "a smoothie bar benefit", "the smoothie bar benefit", "(smoothie bar benefit)", "smoothie bar benefit?", "smoothie bar benefit:", "smoothie bar benefits program provided", "smoothie\u2013bar benefit", "a smoothie bar benefits", "the smoothie bar benefits", "free smoothie bar benefits program", "includes smoothie bar benefit program", "free smoothie bar benefit program", "smoothie bar benefit available", "smoothie bar benefits available", "employee smoothie bar benefits program", "our smoothie bar benefit", "with smoothie bar benefit", "smoothie bar\u2013benefit", "smoothie bar benefit for employees", "smoothie bar benefits for employees", "smoothie bar benefit for all employees", "smoothie bar benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("smoothie bar benefit.").must).toEqual(onlySql);
  expect(post("smoothie  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
