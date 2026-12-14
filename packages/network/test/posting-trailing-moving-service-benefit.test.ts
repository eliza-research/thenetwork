import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["moving service benefit", "moving service benefit program", "moving service provided benefit", "moving service allowance benefit", "moving service stipend benefit", "moving service coverage benefit", "moving service perk benefit program", "moving service access benefit program", "moving service benefit provided", "employee moving service benefit", "moving service benefit program provided", "moving service benefits", "moving service benefit included", "moving service benefit package", "includes moving service benefit", "free moving service benefit", "moving service benefit-program", "moving-service benefit-program", "moving service benefit plan", "moving service benefit offered", "moving service benefits program", "moving service-benefit", "moving-service benefit", "moving-service-benefit", "moving service-benefit program", "moving service benefits package", "employee moving service benefits", "moving service benefits included", "moving-service benefits", "moving service benefits plan", "moving service benefits offered", "includes moving service benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free moving service benefits", "a moving service benefit", "the moving service benefit", "(moving service benefit)", "moving service benefit?", "moving service benefit:", "moving service benefits program provided", "moving\u2013service benefit", "a moving service benefits", "the moving service benefits", "free moving service benefits program", "includes moving service benefit program", "free moving service benefit program", "moving service benefit available", "moving service benefits available", "employee moving service benefits program", "our moving service benefit", "with moving service benefit", "moving service\u2013benefit", "moving service benefit for employees", "moving service benefits for employees", "moving service benefit for all employees", "moving service benefit for staff", "moving service benefits for staff", "moving service benefit for all staff", "moving service benefits for all staff", "moving\u2014service benefit", "moving service\u2014benefit", "moving\u2014service benefits", "moving service\u2014benefits", "moving\u2013service benefits", "moving service\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("moving service benefit.").must).toEqual(onlySql);
  expect(post("moving  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
