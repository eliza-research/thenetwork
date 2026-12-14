import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking discount benefit", "parking discount benefit program", "parking discount provided benefit", "parking discount allowance benefit", "parking discount stipend benefit", "parking discount coverage benefit", "parking discount perk benefit program", "parking discount access benefit program", "parking discount benefit provided", "employee parking discount benefit", "parking discount benefits", "parking discount benefit included", "parking discount benefit package", "includes parking discount benefit", "free parking discount benefit", "parking discount benefit-program", "parking-discount benefit-program", "parking discount benefit plan", "parking discount benefit offered", "parking discount benefits program", "parking discount-benefit", "parking-discount benefit", "parking-discount-benefit", "parking discount-benefit program", "parking discount benefits package", "employee parking discount benefits", "parking discount benefits included", "parking-discount benefits", "parking discount benefits plan", "parking discount benefits offered", "includes parking discount benefits", "free parking discount benefits", "a parking discount benefit", "the parking discount benefit", "(parking discount benefit)", "parking discount benefit?", "parking discount benefit:", "parking\u2013discount benefit", "a parking discount benefits", "the parking discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free parking discount benefits program", "free parking discount benefit program", "parking discount benefit available", "parking discount benefits available", "our parking discount benefit", "with parking discount benefit", "parking discount\u2013benefit", "parking discount benefit for employees", "parking discount benefits for employees", "parking discount benefit for staff", "parking discount benefits for staff", "parking discount benefit for all staff", "parking discount benefits for all staff", "parking\u2014discount benefit", "parking discount\u2014benefit", "parking\u2014discount benefits", "parking discount\u2014benefits", "parking\u2013discount benefits", "parking discount\u2013benefits", "parking discount-benefits", "parking-discount-benefits", "parking discount-benefits program", "parking-discount benefits program", "parking discount benefit for all employees", "parking discount benefits for all employees", "parking-discount benefit program", "parking-discount benefit plan", "parking-discount benefits plan", "parking discount benefit programs", "parking discount benefits programs", "parking discount benefits-program", "parking\u2013discount benefit program", "parking\u2014discount benefit program", "a parking discount benefit program", "the parking discount benefit program", "a parking discount benefits program", "parking\u2013discount\u2013benefit", "parking\u2013discount\u2013benefits", "parking\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking discount benefit.").must).toEqual(onlySql);
  expect(post("parking  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
