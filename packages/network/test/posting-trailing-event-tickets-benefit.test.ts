import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["event tickets benefit", "event tickets benefit program", "event tickets provided benefit", "event tickets allowance benefit", "event tickets stipend benefit", "event tickets coverage benefit", "event tickets perk benefit program", "event tickets access benefit program", "event tickets benefit provided", "employee event tickets benefit", "event tickets benefit program provided", "event tickets benefits", "event tickets benefit included", "event tickets benefit package", "includes event tickets benefit", "free event tickets benefit", "event tickets benefit-program", "event-tickets benefit-program", "event tickets benefit plan", "event tickets benefit offered", "event tickets benefits program", "event tickets-benefit", "event-tickets benefit", "event-tickets-benefit", "event tickets-benefit program", "event tickets benefits package", "employee event tickets benefits", "event tickets benefits included", "event-tickets benefits", "event tickets benefits plan", "event tickets benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes event tickets benefits", "free event tickets benefits", "a event tickets benefit", "the event tickets benefit", "(event tickets benefit)", "event tickets benefit?", "event tickets benefit:", "event tickets benefits program provided", "event\u2013tickets benefit", "a event tickets benefits", "the event tickets benefits", "free event tickets benefits program", "includes event tickets benefit program", "free event tickets benefit program", "event tickets benefit available", "event tickets benefits available", "employee event tickets benefits program", "our event tickets benefit", "with event tickets benefit", "event tickets\u2013benefit", "event tickets benefit for employees", "event tickets benefits for employees", "event tickets benefit for all employees", "event tickets benefits for all employees", "event tickets benefit for staff", "event tickets benefits for staff", "event tickets benefit for all staff", "event tickets benefits for all staff", "event\u2014tickets benefit", "event tickets\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("event tickets benefit.").must).toEqual(onlySql);
  expect(post("event  tickets benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
