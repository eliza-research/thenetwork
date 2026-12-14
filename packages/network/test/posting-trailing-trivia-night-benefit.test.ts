import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["trivia night benefit", "trivia night benefit program", "trivia night provided benefit", "trivia night allowance benefit", "trivia night stipend benefit", "trivia night coverage benefit", "trivia night perk benefit program", "trivia night access benefit program", "trivia night benefit provided", "employee trivia night benefit", "trivia night benefit program provided", "trivia night benefits", "trivia night benefit included", "trivia night benefit package", "includes trivia night benefit", "free trivia night benefit", "trivia night benefit-program", "trivia-night benefit-program", "trivia night benefit plan", "trivia night benefit offered", "trivia night benefits program", "trivia night-benefit", "trivia-night benefit", "trivia-night-benefit", "trivia night-benefit program", "trivia night benefits package", "employee trivia night benefits", "trivia night benefits included", "trivia-night benefits", "trivia night benefits plan", "trivia night benefits offered", "includes trivia night benefits", "free trivia night benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a trivia night benefit", "the trivia night benefit", "(trivia night benefit)", "trivia night benefit?", "trivia night benefit:", "trivia night benefits program provided", "trivia\u2013night benefit", "a trivia night benefits", "the trivia night benefits", "free trivia night benefits program", "includes trivia night benefit program", "free trivia night benefit program", "trivia night benefit available", "trivia night benefits available", "employee trivia night benefits program", "our trivia night benefit", "with trivia night benefit", "trivia night\u2013benefit", "trivia night benefit for employees", "trivia night benefits for employees", "trivia night benefit for all employees", "trivia night benefits for all employees", "trivia night benefit for staff", "trivia night benefits for staff", "trivia night benefit for all staff", "trivia night benefits for all staff", "trivia\u2014night benefit", "trivia night\u2014benefit", "trivia\u2014night benefits", "trivia night\u2014benefits", "trivia\u2013night benefits", "trivia night\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("trivia night benefit.").must).toEqual(onlySql);
  expect(post("trivia  night benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
