import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tea service benefit", "tea service benefit program", "tea service provided benefit", "tea service allowance benefit", "tea service stipend benefit", "tea service coverage benefit", "tea service perk benefit program", "tea service access benefit program", "tea service benefit provided", "employee tea service benefit", "tea service benefit program provided", "tea service benefits", "tea service benefit included", "tea service benefit package", "includes tea service benefit", "free tea service benefit", "tea service benefit-program", "tea-service benefit-program", "tea service benefit plan", "tea service benefit offered", "tea service benefits program", "tea service-benefit", "tea-service benefit", "tea-service-benefit", "tea service-benefit program", "tea service benefits package", "employee tea service benefits", "tea service benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tea-service benefits", "tea service benefits plan", "tea service benefits offered", "includes tea service benefits", "free tea service benefits", "a tea service benefit", "the tea service benefit", "(tea service benefit)", "tea service benefit?", "tea service benefit:", "tea service benefits program provided", "tea\u2013service benefit", "a tea service benefits", "the tea service benefits", "free tea service benefits program", "includes tea service benefit program", "free tea service benefit program", "tea service benefit available", "tea service benefits available", "employee tea service benefits program", "our tea service benefit", "with tea service benefit", "tea service\u2013benefit", "tea service benefit for employees", "tea service benefits for employees", "tea service benefit for all employees", "tea service benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tea service benefit.").must).toEqual(onlySql);
  expect(post("tea  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
