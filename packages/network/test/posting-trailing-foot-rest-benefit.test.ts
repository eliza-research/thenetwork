import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["foot rest benefit", "foot rest benefit program", "foot rest provided benefit", "foot rest allowance benefit", "foot rest stipend benefit", "foot rest coverage benefit", "foot rest perk benefit program", "foot rest access benefit program", "foot rest benefit provided", "employee foot rest benefit", "foot rest benefit program provided", "foot rest benefits", "foot rest benefit included", "foot rest benefit package", "includes foot rest benefit", "free foot rest benefit", "foot rest benefit-program", "foot-rest benefit-program", "foot rest benefit plan", "foot rest benefit offered", "foot rest benefits program", "foot rest-benefit", "foot-rest benefit", "foot-rest-benefit", "foot rest-benefit program", "foot rest benefits package", "employee foot rest benefits", "foot rest benefits included", "foot-rest benefits", "foot rest benefits plan", "foot rest benefits offered", "includes foot rest benefits", "free foot rest benefits", "a foot rest benefit", "the foot rest benefit", "foot-rest benefit program", "foot-rest benefit plan", "foot-rest benefits plan", "foot rest benefit programs", "foot rest benefits programs", "foot rest benefits-program", "foot\u2013rest benefit program", "foot\u2014rest benefit program", "a foot rest benefit program", "the foot rest benefit program", "a foot rest benefits program", "foot\u2013rest\u2013benefit", "foot\u2013rest\u2013benefits", "foot\u2014rest\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(foot rest benefit)", "foot rest benefit?", "foot rest benefit:", "foot rest benefits program provided", "foot\u2013rest benefit", "a foot rest benefits", "the foot rest benefits", "free foot rest benefits program", "includes foot rest benefit program", "free foot rest benefit program", "foot rest benefit available", "foot rest benefits available", "employee foot rest benefits program", "our foot rest benefit", "with foot rest benefit", "foot rest\u2013benefit", "foot rest benefit for employees", "foot rest benefits for employees", "foot rest benefit for all employees", "foot rest benefits for all employees", "foot rest benefit for staff", "foot rest benefits for staff", "foot rest benefit for all staff", "foot rest benefits for all staff", "foot\u2014rest benefit", "foot rest\u2014benefit", "foot\u2014rest benefits", "foot rest\u2014benefits", "foot\u2013rest benefits", "foot rest\u2013benefits", "foot rest-benefits", "foot-rest-benefits", "foot rest-benefits program", "foot-rest benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("foot rest benefit.").must).toEqual(onlySql);
  expect(post("foot  rest benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
