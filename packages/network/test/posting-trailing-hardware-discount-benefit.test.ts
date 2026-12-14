import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hardware discount benefit", "hardware discount benefit program", "hardware discount provided benefit", "hardware discount allowance benefit", "hardware discount stipend benefit", "hardware discount coverage benefit", "hardware discount perk benefit program", "hardware discount access benefit program", "hardware discount benefit provided", "employee hardware discount benefit", "hardware discount benefits", "hardware discount benefit included", "hardware discount benefit package", "includes hardware discount benefit", "free hardware discount benefit", "hardware discount benefit-program", "hardware-discount benefit-program", "hardware discount benefit plan", "hardware discount benefit offered", "hardware discount benefits program", "hardware discount-benefit", "hardware-discount benefit", "hardware-discount-benefit", "hardware discount-benefit program", "hardware discount benefits package", "employee hardware discount benefits", "hardware discount benefits included", "hardware-discount benefits", "hardware discount benefits plan", "hardware discount benefits offered", "includes hardware discount benefits", "free hardware discount benefits", "a hardware discount benefit", "the hardware discount benefit", "(hardware discount benefit)", "hardware discount benefit?", "hardware discount benefit:", "hardware\u2013discount benefit", "a hardware discount benefits", "the hardware discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free hardware discount benefits program", "free hardware discount benefit program", "hardware discount benefit available", "hardware discount benefits available", "our hardware discount benefit", "with hardware discount benefit", "hardware discount\u2013benefit", "hardware discount benefit for employees", "hardware discount benefits for employees", "hardware discount benefit for staff", "hardware discount benefits for staff", "hardware discount benefit for all staff", "hardware discount benefits for all staff", "hardware\u2014discount benefit", "hardware discount\u2014benefit", "hardware\u2014discount benefits", "hardware discount\u2014benefits", "hardware\u2013discount benefits", "hardware discount\u2013benefits", "hardware discount-benefits", "hardware-discount-benefits", "hardware discount-benefits program", "hardware-discount benefits program", "hardware discount benefit for all employees", "hardware discount benefits for all employees", "hardware-discount benefit program", "hardware-discount benefit plan", "hardware-discount benefits plan", "hardware discount benefit programs", "hardware discount benefits programs", "hardware discount benefits-program", "hardware\u2013discount benefit program", "hardware\u2014discount benefit program", "a hardware discount benefit program", "the hardware discount benefit program", "a hardware discount benefits program", "hardware\u2013discount\u2013benefit", "hardware\u2013discount\u2013benefits", "hardware\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hardware discount benefit.").must).toEqual(onlySql);
  expect(post("hardware  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
