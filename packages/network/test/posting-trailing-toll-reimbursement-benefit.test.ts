import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["toll reimbursement benefit", "toll reimbursement benefit program", "toll reimbursement provided benefit", "toll reimbursement allowance benefit", "toll reimbursement stipend benefit", "toll reimbursement coverage benefit", "toll reimbursement perk benefit program", "toll reimbursement benefit provided", "employee toll reimbursement benefit", "toll reimbursement benefits", "toll reimbursement benefit included", "toll reimbursement benefit package", "includes toll reimbursement benefit", "free toll reimbursement benefit", "toll reimbursement benefit-program", "toll-reimbursement benefit-program", "toll reimbursement benefit plan", "toll reimbursement benefit offered", "toll reimbursement benefits program", "toll reimbursement-benefit", "toll-reimbursement benefit", "toll-reimbursement-benefit", "toll reimbursement-benefit program", "toll reimbursement benefits package", "employee toll reimbursement benefits", "toll reimbursement benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["toll-reimbursement benefits", "toll reimbursement benefits plan", "toll reimbursement benefits offered", "includes toll reimbursement benefits", "free toll reimbursement benefits", "a toll reimbursement benefit", "the toll reimbursement benefit", "(toll reimbursement benefit)", "toll reimbursement benefit?", "toll reimbursement benefit:", "toll\u2013reimbursement benefit", "a toll reimbursement benefits", "the toll reimbursement benefits", "free toll reimbursement benefits program", "free toll reimbursement benefit program", "toll reimbursement benefit available", "toll reimbursement benefits available", "our toll reimbursement benefit", "with toll reimbursement benefit", "toll reimbursement\u2013benefit", "toll reimbursement benefit for employees", "toll reimbursement benefit for staff", "toll reimbursement benefits for staff", "toll reimbursement benefit for all staff", "toll\u2014reimbursement benefit", "toll reimbursement\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("toll reimbursement benefit.").must).toEqual(onlySql);
  expect(post("toll  reimbursement benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
