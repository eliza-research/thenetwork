import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sports tickets benefit", "sports tickets benefit program", "sports tickets provided benefit", "sports tickets allowance benefit", "sports tickets stipend benefit", "sports tickets coverage benefit", "sports tickets perk benefit program", "sports tickets access benefit program", "sports tickets benefit provided", "employee sports tickets benefit", "sports tickets benefit program provided", "sports tickets benefits", "sports tickets benefit included", "sports tickets benefit package", "includes sports tickets benefit", "free sports tickets benefit", "sports tickets benefit-program", "sports-tickets benefit-program", "sports tickets benefit plan", "sports tickets benefit offered", "sports tickets benefits program", "sports tickets-benefit", "sports-tickets benefit", "sports-tickets-benefit", "sports tickets-benefit program", "sports tickets benefits package", "employee sports tickets benefits", "sports tickets benefits included", "sports-tickets benefits", "sports tickets benefits plan"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["sports tickets benefits offered", "includes sports tickets benefits", "free sports tickets benefits", "a sports tickets benefit", "the sports tickets benefit", "(sports tickets benefit)", "sports tickets benefit?", "sports tickets benefit:", "sports tickets benefits program provided", "sports\u2013tickets benefit", "a sports tickets benefits", "the sports tickets benefits", "free sports tickets benefits program", "includes sports tickets benefit program", "free sports tickets benefit program", "sports tickets benefit available", "sports tickets benefits available", "employee sports tickets benefits program", "our sports tickets benefit", "with sports tickets benefit", "sports tickets\u2013benefit", "sports tickets benefit for employees", "sports tickets benefits for employees", "sports tickets benefit for all employees", "sports tickets benefit for staff", "sports tickets benefits for staff", "sports tickets benefit for all staff", "sports tickets benefits for all staff", "sports\u2014tickets benefit", "sports tickets\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sports tickets benefit.").must).toEqual(onlySql);
  expect(post("sports  tickets benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
