import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lunch service benefit", "lunch service benefit program", "lunch service provided benefit", "lunch service allowance benefit", "lunch service stipend benefit", "lunch service coverage benefit", "lunch service perk benefit program", "lunch service access benefit program", "lunch service benefit provided", "employee lunch service benefit", "lunch service benefit program provided", "lunch service benefits", "lunch service benefit included", "lunch service benefit package", "includes lunch service benefit", "free lunch service benefit", "lunch service benefit-program", "lunch-service benefit-program", "lunch service benefit plan", "lunch service benefit offered", "lunch service benefits program", "lunch service-benefit", "lunch-service benefit", "lunch-service-benefit", "lunch service-benefit program", "lunch service benefits package", "employee lunch service benefits", "lunch service benefits included", "lunch-service benefits", "lunch service benefits plan", "lunch service benefits offered", "includes lunch service benefits", "free lunch service benefits", "a lunch service benefit", "lunch-service benefit program", "lunch-service benefit plan", "lunch-service benefits plan", "lunch service benefit programs", "lunch service benefits programs", "lunch service benefits-program", "lunch\u2013service benefit program", "lunch\u2014service benefit program", "a lunch service benefit program", "the lunch service benefit program", "a lunch service benefits program", "lunch\u2013service\u2013benefit", "lunch\u2013service\u2013benefits", "lunch\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the lunch service benefit", "(lunch service benefit)", "lunch service benefit?", "lunch service benefit:", "lunch service benefits program provided", "lunch\u2013service benefit", "a lunch service benefits", "the lunch service benefits", "free lunch service benefits program", "includes lunch service benefit program", "free lunch service benefit program", "lunch service benefit available", "lunch service benefits available", "employee lunch service benefits program", "our lunch service benefit", "with lunch service benefit", "lunch service\u2013benefit", "lunch service benefit for employees", "lunch service benefits for employees", "lunch service benefit for all employees", "lunch service benefits for all employees", "lunch service benefit for staff", "lunch service benefits for staff", "lunch service benefit for all staff", "lunch service benefits for all staff", "lunch\u2014service benefit", "lunch service\u2014benefit", "lunch\u2014service benefits", "lunch service\u2014benefits", "lunch\u2013service benefits", "lunch service\u2013benefits", "lunch service-benefits", "lunch-service-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lunch service benefit.").must).toEqual(onlySql);
  expect(post("lunch  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
