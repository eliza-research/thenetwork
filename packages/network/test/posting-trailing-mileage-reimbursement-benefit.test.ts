import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mileage reimbursement benefit", "mileage reimbursement benefit program", "mileage reimbursement provided benefit", "mileage reimbursement allowance benefit", "mileage reimbursement stipend benefit", "mileage reimbursement coverage benefit", "mileage reimbursement benefit provided", "employee mileage reimbursement benefit", "mileage reimbursement benefits", "mileage reimbursement benefit included", "mileage reimbursement benefit package", "includes mileage reimbursement benefit", "free mileage reimbursement benefit", "mileage reimbursement benefit-program", "mileage-reimbursement benefit-program", "mileage reimbursement benefit plan", "mileage reimbursement benefit offered", "mileage reimbursement benefits program", "mileage reimbursement-benefit", "mileage-reimbursement benefit", "mileage-reimbursement-benefit", "mileage reimbursement-benefit program", "mileage reimbursement benefits package", "employee mileage reimbursement benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mileage reimbursement benefits included", "mileage-reimbursement benefits", "mileage reimbursement benefits plan", "mileage reimbursement benefits offered", "includes mileage reimbursement benefits", "free mileage reimbursement benefits", "a mileage reimbursement benefit", "the mileage reimbursement benefit", "(mileage reimbursement benefit)", "mileage reimbursement benefit?", "mileage reimbursement benefit:", "mileage\u2013reimbursement benefit", "a mileage reimbursement benefits", "the mileage reimbursement benefits", "mileage reimbursement benefit available", "mileage reimbursement benefits available", "our mileage reimbursement benefit", "with mileage reimbursement benefit", "mileage reimbursement\u2013benefit", "mileage reimbursement benefit for staff", "mileage reimbursement benefits for staff", "mileage\u2014reimbursement benefit", "mileage reimbursement\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mileage reimbursement benefit.").must).toEqual(onlySql);
  expect(post("mileage  reimbursement benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
