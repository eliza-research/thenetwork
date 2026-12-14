import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["power adapter benefit", "power adapter benefit program", "power adapter provided benefit", "power adapter allowance benefit", "power adapter stipend benefit", "power adapter coverage benefit", "power adapter perk benefit program", "power adapter access benefit program", "power adapter benefit provided", "employee power adapter benefit", "power adapter benefit program provided", "power adapter benefits", "power adapter benefit included", "power adapter benefit package", "includes power adapter benefit", "free power adapter benefit", "power adapter benefit-program", "power-adapter benefit-program", "power adapter benefit plan", "power adapter benefit offered", "power adapter benefits program", "power adapter-benefit", "power-adapter benefit", "power-adapter-benefit", "power adapter-benefit program", "power adapter benefits package", "employee power adapter benefits", "power adapter benefits included", "power-adapter benefits", "power adapter benefits plan", "power adapter benefits offered", "includes power adapter benefits", "free power adapter benefits", "a power adapter benefit", "the power adapter benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(power adapter benefit)", "power adapter benefit?", "power adapter benefit:", "power adapter benefits program provided", "power\u2013adapter benefit", "a power adapter benefits", "the power adapter benefits", "free power adapter benefits program", "includes power adapter benefit program", "free power adapter benefit program", "power adapter benefit available", "power adapter benefits available", "employee power adapter benefits program", "our power adapter benefit", "with power adapter benefit", "power adapter\u2013benefit", "power adapter benefit for employees", "power adapter benefits for employees", "power adapter benefit for all employees", "power adapter benefits for all employees", "power adapter benefit for staff", "power adapter benefits for staff", "power adapter benefit for all staff", "power adapter benefits for all staff", "power\u2014adapter benefit", "power adapter\u2014benefit", "power\u2014adapter benefits", "power adapter\u2014benefits", "power\u2013adapter benefits", "power adapter\u2013benefits", "power adapter-benefits", "power-adapter-benefits", "power adapter-benefits program", "power-adapter benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("power adapter benefit.").must).toEqual(onlySql);
  expect(post("power  adapter benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
