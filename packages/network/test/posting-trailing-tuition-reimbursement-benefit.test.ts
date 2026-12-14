import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tuition reimbursement benefit", "tuition reimbursement benefit program", "tuition reimbursement provided benefit", "tuition reimbursement allowance benefit", "tuition reimbursement stipend benefit", "tuition reimbursement coverage benefit", "tuition reimbursement benefit provided", "employee tuition reimbursement benefit", "tuition reimbursement benefits", "tuition reimbursement benefit included", "tuition reimbursement benefit package", "includes tuition reimbursement benefit", "free tuition reimbursement benefit", "tuition reimbursement benefit-program", "tuition-reimbursement benefit-program", "tuition reimbursement benefit plan", "tuition reimbursement benefit offered", "tuition reimbursement benefits program", "tuition reimbursement-benefit", "tuition-reimbursement benefit", "tuition-reimbursement-benefit", "tuition reimbursement-benefit program", "tuition reimbursement benefits package", "employee tuition reimbursement benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tuition reimbursement benefits included", "tuition-reimbursement benefits", "tuition reimbursement benefits plan", "tuition reimbursement benefits offered", "includes tuition reimbursement benefits", "free tuition reimbursement benefits", "a tuition reimbursement benefit", "the tuition reimbursement benefit", "(tuition reimbursement benefit)", "tuition reimbursement benefit?", "tuition reimbursement benefit:", "tuition\u2013reimbursement benefit", "a tuition reimbursement benefits", "the tuition reimbursement benefits", "tuition reimbursement benefit available", "tuition reimbursement benefits available", "our tuition reimbursement benefit", "with tuition reimbursement benefit", "tuition reimbursement\u2013benefit", "tuition reimbursement benefit for staff", "tuition reimbursement benefits for staff", "tuition\u2014reimbursement benefit", "tuition reimbursement\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tuition reimbursement benefit.").must).toEqual(onlySql);
  expect(post("tuition  reimbursement benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
