import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["catering service benefit", "catering service benefit program", "catering service provided benefit", "catering service allowance benefit", "catering service stipend benefit", "catering service coverage benefit", "catering service perk benefit program", "catering service access benefit program", "catering service benefit provided", "employee catering service benefit", "catering service benefits", "catering service benefit included", "catering service benefit package", "includes catering service benefit", "free catering service benefit", "catering service benefit-program", "catering-service benefit-program", "catering service benefit plan", "catering service benefit offered", "catering service benefits program", "catering service-benefit", "catering-service benefit", "catering-service-benefit", "catering service-benefit program", "catering service benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee catering service benefits", "catering service benefits included", "catering-service benefits", "catering service benefits plan", "catering service benefits offered", "includes catering service benefits", "free catering service benefits", "a catering service benefit", "the catering service benefit", "(catering service benefit)", "catering service benefit?", "catering service benefit:", "catering\u2013service benefit", "a catering service benefits", "the catering service benefits", "free catering service benefits program", "free catering service benefit program", "catering service benefit available", "catering service benefits available", "our catering service benefit", "with catering service benefit", "catering service\u2013benefit", "catering service benefit for employees", "catering service benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("catering service benefit.").must).toEqual(onlySql);
  expect(post("catering  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
