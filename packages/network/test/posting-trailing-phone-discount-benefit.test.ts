import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone discount benefit", "phone discount benefit program", "phone discount provided benefit", "phone discount allowance benefit", "phone discount stipend benefit", "phone discount coverage benefit", "phone discount perk benefit program", "phone discount access benefit program", "phone discount benefit provided", "employee phone discount benefit", "phone discount benefit program provided", "phone discount benefits", "phone discount benefit included", "phone discount benefit package", "includes phone discount benefit", "free phone discount benefit", "phone discount benefit-program", "phone-discount benefit-program", "phone discount benefit plan", "phone discount benefit offered", "phone discount benefits program", "phone discount-benefit", "phone-discount benefit", "phone-discount-benefit", "phone discount-benefit program", "phone discount benefits package", "employee phone discount benefits", "phone discount benefits included", "phone-discount benefits", "phone discount benefits plan", "phone discount benefits offered", "includes phone discount benefits", "free phone discount benefits", "a phone discount benefit", "the phone discount benefit", "(phone discount benefit)", "phone discount benefit?", "phone discount benefit:", "phone discount benefits program provided", "phone\u2013discount benefit", "a phone discount benefits", "the phone discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free phone discount benefits program", "includes phone discount benefit program", "free phone discount benefit program", "phone discount benefit available", "phone discount benefits available", "employee phone discount benefits program", "our phone discount benefit", "with phone discount benefit", "phone discount\u2013benefit", "phone discount benefit for employees", "phone discount benefits for employees", "phone discount benefit for all employees", "phone discount benefit for staff", "phone discount benefits for staff", "phone discount benefit for all staff", "phone discount benefits for all staff", "phone\u2014discount benefit", "phone discount\u2014benefit", "phone\u2014discount benefits", "phone discount\u2014benefits", "phone\u2013discount benefits", "phone discount\u2013benefits", "phone discount-benefits", "phone-discount-benefits", "phone discount-benefits program", "phone-discount benefits program", "phone discount benefits for all employees", "phone-discount benefit program", "phone-discount benefit plan", "phone-discount benefits plan", "phone discount benefit programs", "phone discount benefits programs", "phone discount benefits-program", "phone\u2013discount benefit program", "phone\u2014discount benefit program", "a phone discount benefit program", "the phone discount benefit program", "a phone discount benefits program", "phone\u2013discount\u2013benefit", "phone\u2013discount\u2013benefits", "phone\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone discount benefit.").must).toEqual(onlySql);
  expect(post("phone  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
