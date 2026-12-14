import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["travel reimbursement benefit", "travel reimbursement benefit program", "travel reimbursement provided benefit", "travel reimbursement allowance benefit", "travel reimbursement stipend benefit", "travel reimbursement coverage benefit", "travel reimbursement benefit provided", "employee travel reimbursement benefit", "travel reimbursement benefits", "travel reimbursement benefit included", "travel reimbursement benefit package", "includes travel reimbursement benefit", "free travel reimbursement benefit", "travel reimbursement benefit-program", "travel-reimbursement benefit-program", "travel reimbursement benefit plan", "travel reimbursement benefit offered", "travel reimbursement benefits program", "travel reimbursement-benefit", "travel-reimbursement benefit", "travel-reimbursement-benefit", "travel reimbursement-benefit program", "travel reimbursement benefits package", "employee travel reimbursement benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["travel reimbursement benefits included", "travel-reimbursement benefits", "travel reimbursement benefits plan", "travel reimbursement benefits offered", "includes travel reimbursement benefits", "free travel reimbursement benefits", "a travel reimbursement benefit", "the travel reimbursement benefit", "(travel reimbursement benefit)", "travel reimbursement benefit?", "travel reimbursement benefit:", "travel\u2013reimbursement benefit", "a travel reimbursement benefits", "the travel reimbursement benefits", "travel reimbursement benefit available", "travel reimbursement benefits available", "our travel reimbursement benefit", "with travel reimbursement benefit", "travel reimbursement\u2013benefit", "travel reimbursement benefit for staff", "travel reimbursement benefits for staff", "travel\u2014reimbursement benefit", "travel reimbursement\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("travel reimbursement benefit.").must).toEqual(onlySql);
  expect(post("travel  reimbursement benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
