import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking reimbursement benefit", "parking reimbursement benefit program", "parking reimbursement provided benefit", "parking reimbursement allowance benefit", "parking reimbursement stipend benefit", "parking reimbursement coverage benefit", "parking reimbursement benefit provided", "employee parking reimbursement benefit", "parking reimbursement benefits", "parking reimbursement benefit included", "parking reimbursement benefit package", "includes parking reimbursement benefit", "free parking reimbursement benefit", "parking reimbursement benefit-program", "parking-reimbursement benefit-program", "parking reimbursement benefit plan", "parking reimbursement benefit offered", "parking reimbursement benefits program", "parking reimbursement-benefit", "parking-reimbursement benefit", "parking-reimbursement-benefit", "parking reimbursement-benefit program", "parking reimbursement benefits package", "employee parking reimbursement benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["parking reimbursement benefits included", "parking-reimbursement benefits", "parking reimbursement benefits plan", "parking reimbursement benefits offered", "includes parking reimbursement benefits", "free parking reimbursement benefits", "a parking reimbursement benefit", "the parking reimbursement benefit", "(parking reimbursement benefit)", "parking reimbursement benefit?", "parking reimbursement benefit:", "parking\u2013reimbursement benefit", "a parking reimbursement benefits", "the parking reimbursement benefits", "parking reimbursement benefit available", "parking reimbursement benefits available", "our parking reimbursement benefit", "with parking reimbursement benefit", "parking reimbursement\u2013benefit", "parking reimbursement benefit for staff", "parking reimbursement benefits for staff", "parking\u2014reimbursement benefit", "parking reimbursement\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking reimbursement benefit.").must).toEqual(onlySql);
  expect(post("parking  reimbursement benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
