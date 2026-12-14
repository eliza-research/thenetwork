import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["concert tickets benefit", "concert tickets benefit program", "concert tickets provided benefit", "concert tickets allowance benefit", "concert tickets stipend benefit", "concert tickets coverage benefit", "concert tickets perk benefit program", "concert tickets access benefit program", "concert tickets benefit provided", "employee concert tickets benefit", "concert tickets benefit program provided", "concert tickets benefits", "concert tickets benefit included", "concert tickets benefit package", "includes concert tickets benefit", "free concert tickets benefit", "concert tickets benefit-program", "concert-tickets benefit-program", "concert tickets benefit plan", "concert tickets benefit offered", "concert tickets benefits program", "concert tickets-benefit", "concert-tickets benefit", "concert-tickets-benefit", "concert tickets-benefit program", "concert tickets benefits package", "employee concert tickets benefits", "concert tickets benefits included", "concert-tickets benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["concert tickets benefits plan", "concert tickets benefits offered", "includes concert tickets benefits", "free concert tickets benefits", "a concert tickets benefit", "the concert tickets benefit", "(concert tickets benefit)", "concert tickets benefit?", "concert tickets benefit:", "concert\u2013tickets benefit", "a concert tickets benefits", "the concert tickets benefits", "free concert tickets benefits program", "includes concert tickets benefit program", "free concert tickets benefit program", "concert tickets benefit available", "concert tickets benefits available", "our concert tickets benefit", "with concert tickets benefit", "concert tickets\u2013benefit", "concert tickets benefit for employees", "concert tickets benefits for employees", "concert tickets benefit for staff", "concert tickets benefits for staff", "concert tickets benefit for all staff", "concert tickets benefits for all staff", "concert\u2014tickets benefit", "concert tickets\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("concert tickets benefit.").must).toEqual(onlySql);
  expect(post("concert  tickets benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
