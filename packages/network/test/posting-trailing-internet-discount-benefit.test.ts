import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["internet discount benefit", "internet discount benefit program", "internet discount provided benefit", "internet discount allowance benefit", "internet discount stipend benefit", "internet discount coverage benefit", "internet discount perk benefit program", "internet discount access benefit program", "internet discount benefit provided", "employee internet discount benefit", "internet discount benefits", "internet discount benefit included", "internet discount benefit package", "includes internet discount benefit", "free internet discount benefit", "internet discount benefit-program", "internet-discount benefit-program", "internet discount benefit plan", "internet discount benefit offered", "internet discount benefits program", "internet discount-benefit", "internet-discount benefit", "internet-discount-benefit", "internet discount-benefit program", "internet discount benefits package", "employee internet discount benefits", "internet discount benefits included", "internet-discount benefits", "internet discount benefits plan", "internet discount benefits offered", "includes internet discount benefits", "free internet discount benefits", "a internet discount benefit", "the internet discount benefit", "(internet discount benefit)", "internet discount benefit?", "internet discount benefit:", "internet\u2013discount benefit", "a internet discount benefits", "the internet discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free internet discount benefits program", "free internet discount benefit program", "internet discount benefit available", "internet discount benefits available", "our internet discount benefit", "with internet discount benefit", "internet discount\u2013benefit", "internet discount benefit for employees", "internet discount benefits for employees", "internet discount benefit for staff", "internet discount benefits for staff", "internet discount benefit for all staff", "internet discount benefits for all staff", "internet\u2014discount benefit", "internet discount\u2014benefit", "internet\u2014discount benefits", "internet discount\u2014benefits", "internet\u2013discount benefits", "internet discount\u2013benefits", "internet discount-benefits", "internet-discount-benefits", "internet discount-benefits program", "internet-discount benefits program", "internet discount benefit for all employees", "internet discount benefits for all employees", "internet-discount benefit program", "internet-discount benefit plan", "internet-discount benefits plan", "internet discount benefit programs", "internet discount benefits programs", "internet discount benefits-program", "internet\u2013discount benefit program", "internet\u2014discount benefit program", "a internet discount benefit program", "the internet discount benefit program", "a internet discount benefits program", "internet\u2013discount\u2013benefit", "internet\u2013discount\u2013benefits", "internet\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("internet discount benefit.").must).toEqual(onlySql);
  expect(post("internet  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
