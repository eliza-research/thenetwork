import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lift ticket benefit", "lift ticket benefit program", "lift ticket provided benefit", "lift ticket allowance benefit", "lift ticket stipend benefit", "lift ticket coverage benefit", "lift ticket perk benefit program", "lift ticket access benefit program", "lift ticket benefit provided", "employee lift ticket benefit", "lift ticket benefit program provided", "lift ticket benefits", "lift ticket benefit included", "lift ticket benefit package", "includes lift ticket benefit", "free lift ticket benefit", "lift ticket benefit-program", "lift-ticket benefit-program", "lift ticket benefit plan", "lift ticket benefit offered", "lift ticket benefits program", "lift ticket-benefit", "lift-ticket benefit", "lift-ticket-benefit", "lift ticket-benefit program", "lift ticket benefits package", "employee lift ticket benefits", "lift ticket benefits included", "lift-ticket benefits", "lift ticket benefits plan", "lift ticket benefits offered", "includes lift ticket benefits", "free lift ticket benefits", "a lift ticket benefit", "the lift ticket benefit", "(lift ticket benefit)", "lift ticket benefit?", "lift ticket benefit:", "lift ticket benefits program provided", "lift\u2013ticket benefit", "a lift ticket benefits", "the lift ticket benefits", "free lift ticket benefits program", "includes lift ticket benefit program", "lift ticket benefit for team members", "lift ticket benefits for team members", "lift ticket benefit for the team members", "lift ticket benefit for all team members", "lift ticket benefit for colleagues", "lift ticket benefits for colleagues", "lift ticket benefit for teammates", "lift ticket benefits for teammates", "lift ticket benefit for workers", "lift ticket benefits for workers", "lift ticket benefit for all workers", "lift ticket benefit for personnel", "lift ticket benefits for personnel", "including lift ticket benefit", "including lift ticket benefits", "includes a lift ticket benefit", "includes the lift ticket benefit", "lift ticket benefit packages", "lift ticket benefits packages", "lift ticket benefit for everyone", "lift ticket benefit for members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free lift ticket benefit program", "lift ticket benefit available", "lift ticket benefits available", "employee lift ticket benefits program", "our lift ticket benefit", "with lift ticket benefit", "lift ticket\u2013benefit", "lift ticket benefit for employees", "lift ticket benefits for employees", "lift ticket benefit for all employees", "lift ticket benefits for all employees", "lift ticket benefit for staff", "lift ticket benefits for staff", "lift ticket benefit for all staff", "lift ticket benefits for all staff", "lift\u2014ticket benefit", "lift ticket\u2014benefit", "lift\u2014ticket benefits", "lift ticket\u2014benefits", "lift\u2013ticket benefits", "lift ticket\u2013benefits", "lift ticket-benefits", "lift-ticket-benefits", "lift ticket-benefits program", "lift-ticket benefits program", "lift-ticket benefit program", "lift-ticket benefit plan", "lift-ticket benefits plan", "lift ticket benefit programs", "lift ticket benefits programs", "lift ticket benefits-program", "lift\u2013ticket benefit program", "lift\u2014ticket benefit program", "a lift ticket benefit program", "the lift ticket benefit program", "a lift ticket benefits program", "lift\u2013ticket\u2013benefit", "lift\u2013ticket\u2013benefits", "lift\u2014ticket\u2014benefit", "lift ticket benefit for team", "lift ticket benefits for team", "lift ticket benefit for the team", "lift ticket benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lift ticket benefit.").must).toEqual(onlySql);
  expect(post("lift  ticket benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
