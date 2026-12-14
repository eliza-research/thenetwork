import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["theater tickets benefit", "theater tickets benefit program", "theater tickets provided benefit", "theater tickets allowance benefit", "theater tickets stipend benefit", "theater tickets coverage benefit", "theater tickets perk benefit program", "theater tickets access benefit program", "theater tickets benefit provided", "employee theater tickets benefit", "theater tickets benefit program provided", "theater tickets benefits", "theater tickets benefit included", "theater tickets benefit package", "includes theater tickets benefit", "free theater tickets benefit", "theater tickets benefit-program", "theater-tickets benefit-program", "theater tickets benefit plan", "theater tickets benefit offered", "theater tickets benefits program", "theater tickets-benefit", "theater-tickets benefit", "theater-tickets-benefit", "theater tickets-benefit program", "theater tickets benefits package", "employee theater tickets benefits", "theater tickets benefits included", "theater-tickets benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["theater tickets benefits plan", "theater tickets benefits offered", "includes theater tickets benefits", "free theater tickets benefits", "a theater tickets benefit", "the theater tickets benefit", "(theater tickets benefit)", "theater tickets benefit?", "theater tickets benefit:", "theater\u2013tickets benefit", "a theater tickets benefits", "the theater tickets benefits", "free theater tickets benefits program", "includes theater tickets benefit program", "free theater tickets benefit program", "theater tickets benefit available", "theater tickets benefits available", "our theater tickets benefit", "with theater tickets benefit", "theater tickets\u2013benefit", "theater tickets benefit for employees", "theater tickets benefits for employees", "theater tickets benefit for staff", "theater tickets benefits for staff", "theater tickets benefit for all staff", "theater tickets benefits for all staff", "theater\u2014tickets benefit", "theater tickets\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("theater tickets benefit.").must).toEqual(onlySql);
  expect(post("theater  tickets benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
