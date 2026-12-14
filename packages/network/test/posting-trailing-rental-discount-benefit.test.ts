import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rental discount benefit", "rental discount benefit program", "rental discount provided benefit", "rental discount allowance benefit", "rental discount stipend benefit", "rental discount coverage benefit", "rental discount perk benefit program", "rental discount access benefit program", "rental discount benefit provided", "employee rental discount benefit", "rental discount benefit program provided", "rental discount benefits", "rental discount benefit included", "rental discount benefit package", "includes rental discount benefit", "free rental discount benefit", "rental discount benefit-program", "rental-discount benefit-program", "rental discount benefit plan", "rental discount benefit offered", "rental discount benefits program", "rental discount-benefit", "rental-discount benefit", "rental-discount-benefit", "rental discount-benefit program", "rental discount benefits package", "employee rental discount benefits", "rental discount benefits included", "rental-discount benefits", "rental discount benefits plan", "rental discount benefits offered", "includes rental discount benefits", "free rental discount benefits", "a rental discount benefit", "the rental discount benefit", "(rental discount benefit)", "rental discount benefit?", "rental discount benefit:", "rental\u2013discount benefit", "a rental discount benefits", "the rental discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free rental discount benefits program", "includes rental discount benefit program", "free rental discount benefit program", "rental discount benefit available", "rental discount benefits available", "our rental discount benefit", "with rental discount benefit", "rental discount\u2013benefit", "rental discount benefit for employees", "rental discount benefits for employees", "rental discount benefit for staff", "rental discount benefits for staff", "rental discount benefit for all staff", "rental discount benefits for all staff", "rental\u2014discount benefit", "rental discount\u2014benefit", "rental\u2014discount benefits", "rental discount\u2014benefits", "rental\u2013discount benefits", "rental discount\u2013benefits", "rental discount-benefits", "rental-discount-benefits", "rental discount-benefits program", "rental-discount benefits program", "rental discount benefit for all employees", "rental discount benefits for all employees", "rental-discount benefit program", "rental-discount benefit plan", "rental-discount benefits plan", "rental discount benefit programs", "rental discount benefits programs", "rental discount benefits-program", "rental\u2013discount benefit program", "rental\u2014discount benefit program", "a rental discount benefit program", "the rental discount benefit program", "a rental discount benefits program", "rental\u2013discount\u2013benefit", "rental\u2013discount\u2013benefits", "rental\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rental discount benefit.").must).toEqual(onlySql);
  expect(post("rental  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
