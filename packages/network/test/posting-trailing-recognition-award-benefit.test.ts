import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["recognition award benefit", "recognition award benefit program", "recognition award provided benefit", "recognition award allowance benefit", "recognition award stipend benefit", "recognition award coverage benefit", "recognition award perk benefit program", "recognition award access benefit program", "recognition award benefit provided", "employee recognition award benefit", "recognition award benefits", "recognition award benefit included", "recognition award benefit package", "includes recognition award benefit", "free recognition award benefit", "recognition award benefit-program", "recognition-award benefit-program", "recognition award benefit plan", "recognition award benefit offered", "recognition award benefits program", "recognition award-benefit", "recognition-award benefit", "recognition-award-benefit", "recognition award-benefit program", "recognition award benefits package", "employee recognition award benefits", "recognition award benefits included", "recognition-award benefits", "recognition award benefits plan", "recognition award benefits offered", "includes recognition award benefits", "free recognition award benefits", "a recognition award benefit", "the recognition award benefit", "(recognition award benefit)", "recognition award benefit?", "recognition award benefit:", "recognition\u2013award benefit", "a recognition award benefits", "the recognition award benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free recognition award benefits program", "free recognition award benefit program", "recognition award benefit available", "recognition award benefits available", "our recognition award benefit", "with recognition award benefit", "recognition award\u2013benefit", "recognition award benefit for employees", "recognition award benefits for employees", "recognition award benefit for staff", "recognition award benefits for staff", "recognition award benefit for all staff", "recognition award benefits for all staff", "recognition\u2014award benefit", "recognition award\u2014benefit", "recognition\u2014award benefits", "recognition award\u2014benefits", "recognition\u2013award benefits", "recognition award\u2013benefits", "recognition award-benefits", "recognition-award-benefits", "recognition award-benefits program", "recognition-award benefits program", "recognition award benefit for all employees", "recognition award benefits for all employees", "recognition-award benefit program", "recognition-award benefit plan", "recognition-award benefits plan", "recognition award benefit programs", "recognition award benefits programs", "recognition award benefits-program", "recognition\u2013award benefit program", "recognition\u2014award benefit program", "a recognition award benefit program", "the recognition award benefit program", "a recognition award benefits program", "recognition\u2013award\u2013benefit", "recognition\u2013award\u2013benefits", "recognition\u2014award\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("recognition award benefit.").must).toEqual(onlySql);
  expect(post("recognition  award benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
