import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flight discount benefit", "flight discount benefit program", "flight discount provided benefit", "flight discount allowance benefit", "flight discount stipend benefit", "flight discount coverage benefit", "flight discount perk benefit program", "flight discount access benefit program", "flight discount benefit provided", "employee flight discount benefit", "flight discount benefit program provided", "flight discount benefits", "flight discount benefit included", "flight discount benefit package", "includes flight discount benefit", "free flight discount benefit", "flight discount benefit-program", "flight-discount benefit-program", "flight discount benefit plan", "flight discount benefit offered", "flight discount benefits program", "flight discount-benefit", "flight-discount benefit", "flight-discount-benefit", "flight discount-benefit program", "flight discount benefits package", "employee flight discount benefits", "flight discount benefits included", "flight-discount benefits", "flight discount benefits plan", "flight discount benefits offered", "includes flight discount benefits", "free flight discount benefits", "a flight discount benefit", "the flight discount benefit", "(flight discount benefit)", "flight discount benefit?", "flight discount benefit:", "flight\u2013discount benefit", "a flight discount benefits", "the flight discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free flight discount benefits program", "includes flight discount benefit program", "free flight discount benefit program", "flight discount benefit available", "flight discount benefits available", "our flight discount benefit", "with flight discount benefit", "flight discount\u2013benefit", "flight discount benefit for employees", "flight discount benefits for employees", "flight discount benefit for staff", "flight discount benefits for staff", "flight discount benefit for all staff", "flight discount benefits for all staff", "flight\u2014discount benefit", "flight discount\u2014benefit", "flight\u2014discount benefits", "flight discount\u2014benefits", "flight\u2013discount benefits", "flight discount\u2013benefits", "flight discount-benefits", "flight-discount-benefits", "flight discount-benefits program", "flight-discount benefits program", "flight discount benefit for all employees", "flight discount benefits for all employees", "flight-discount benefit program", "flight-discount benefit plan", "flight-discount benefits plan", "flight discount benefit programs", "flight discount benefits programs", "flight discount benefits-program", "flight\u2013discount benefit program", "flight\u2014discount benefit program", "a flight discount benefit program", "the flight discount benefit program", "a flight discount benefits program", "flight\u2013discount\u2013benefit", "flight\u2013discount\u2013benefits", "flight\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("flight discount benefit.").must).toEqual(onlySql);
  expect(post("flight  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
