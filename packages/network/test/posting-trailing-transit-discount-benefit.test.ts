import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["transit discount benefit", "transit discount benefit program", "transit discount provided benefit", "transit discount allowance benefit", "transit discount stipend benefit", "transit discount coverage benefit", "transit discount perk benefit program", "transit discount access benefit program", "transit discount benefit provided", "employee transit discount benefit", "transit discount benefits", "transit discount benefit included", "transit discount benefit package", "includes transit discount benefit", "free transit discount benefit", "transit discount benefit-program", "transit-discount benefit-program", "transit discount benefit plan", "transit discount benefit offered", "transit discount benefits program", "transit discount-benefit", "transit-discount benefit", "transit-discount-benefit", "transit discount-benefit program", "transit discount benefits package", "employee transit discount benefits", "transit discount benefits included", "transit-discount benefits", "transit discount benefits plan", "transit discount benefits offered", "includes transit discount benefits", "free transit discount benefits", "a transit discount benefit", "the transit discount benefit", "(transit discount benefit)", "transit discount benefit?", "transit discount benefit:", "transit\u2013discount benefit", "a transit discount benefits", "the transit discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free transit discount benefits program", "free transit discount benefit program", "transit discount benefit available", "transit discount benefits available", "our transit discount benefit", "with transit discount benefit", "transit discount\u2013benefit", "transit discount benefit for employees", "transit discount benefits for employees", "transit discount benefit for staff", "transit discount benefits for staff", "transit discount benefit for all staff", "transit discount benefits for all staff", "transit\u2014discount benefit", "transit discount\u2014benefit", "transit\u2014discount benefits", "transit discount\u2014benefits", "transit\u2013discount benefits", "transit discount\u2013benefits", "transit discount-benefits", "transit-discount-benefits", "transit discount-benefits program", "transit-discount benefits program", "transit discount benefit for all employees", "transit discount benefits for all employees", "transit-discount benefit program", "transit-discount benefit plan", "transit-discount benefits plan", "transit discount benefit programs", "transit discount benefits programs", "transit discount benefits-program", "transit\u2013discount benefit program", "transit\u2014discount benefit program", "a transit discount benefit program", "the transit discount benefit program", "a transit discount benefits program", "transit\u2013discount\u2013benefit", "transit\u2013discount\u2013benefits", "transit\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("transit discount benefit.").must).toEqual(onlySql);
  expect(post("transit  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
