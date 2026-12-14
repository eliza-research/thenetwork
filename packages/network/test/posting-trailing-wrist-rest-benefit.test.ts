import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wrist rest benefit", "wrist rest benefit program", "wrist rest provided benefit", "wrist rest allowance benefit", "wrist rest stipend benefit", "wrist rest coverage benefit", "wrist rest perk benefit program", "wrist rest access benefit program", "wrist rest benefit provided", "employee wrist rest benefit", "wrist rest benefit program provided", "wrist rest benefits", "wrist rest benefit included", "wrist rest benefit package", "includes wrist rest benefit", "free wrist rest benefit", "wrist rest benefit-program", "wrist-rest benefit-program", "wrist rest benefit plan", "wrist rest benefit offered", "wrist rest benefits program", "wrist rest-benefit", "wrist-rest benefit", "wrist-rest-benefit", "wrist rest-benefit program", "wrist rest benefits package", "employee wrist rest benefits", "wrist rest benefits included", "wrist-rest benefits", "wrist rest benefits plan", "wrist rest benefits offered", "includes wrist rest benefits", "free wrist rest benefits", "a wrist rest benefit", "the wrist rest benefit", "wrist-rest benefit program", "wrist-rest benefit plan", "wrist-rest benefits plan", "wrist rest benefit programs", "wrist rest benefits programs", "wrist rest benefits-program", "wrist\u2013rest benefit program", "wrist\u2014rest benefit program", "a wrist rest benefit program", "the wrist rest benefit program", "a wrist rest benefits program", "wrist\u2013rest\u2013benefit", "wrist\u2013rest\u2013benefits", "wrist\u2014rest\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(wrist rest benefit)", "wrist rest benefit?", "wrist rest benefit:", "wrist rest benefits program provided", "wrist\u2013rest benefit", "a wrist rest benefits", "the wrist rest benefits", "free wrist rest benefits program", "includes wrist rest benefit program", "free wrist rest benefit program", "wrist rest benefit available", "wrist rest benefits available", "employee wrist rest benefits program", "our wrist rest benefit", "with wrist rest benefit", "wrist rest\u2013benefit", "wrist rest benefit for employees", "wrist rest benefits for employees", "wrist rest benefit for all employees", "wrist rest benefits for all employees", "wrist rest benefit for staff", "wrist rest benefits for staff", "wrist rest benefit for all staff", "wrist rest benefits for all staff", "wrist\u2014rest benefit", "wrist rest\u2014benefit", "wrist\u2014rest benefits", "wrist rest\u2014benefits", "wrist\u2013rest benefits", "wrist rest\u2013benefits", "wrist rest-benefits", "wrist-rest-benefits", "wrist rest-benefits program", "wrist-rest benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wrist rest benefit.").must).toEqual(onlySql);
  expect(post("wrist  rest benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
