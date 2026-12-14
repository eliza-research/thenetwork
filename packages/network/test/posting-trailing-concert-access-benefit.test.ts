import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["concert access benefit", "concert access benefit program", "concert access provided benefit", "concert access allowance benefit", "concert access stipend benefit", "concert access coverage benefit", "concert access perk benefit program", "concert access access benefit program", "concert access benefit provided", "employee concert access benefit", "concert access benefit program provided", "concert access benefits", "concert access benefit included", "concert access benefit package", "includes concert access benefit", "free concert access benefit", "concert access benefit-program", "concert-access benefit-program", "concert access benefit plan", "concert access benefit offered", "concert access benefits program", "concert access-benefit", "concert-access benefit", "concert-access-benefit", "concert access-benefit program", "concert access benefits package", "employee concert access benefits", "concert access benefits included", "concert-access benefits", "concert access benefits plan", "concert access benefits offered", "includes concert access benefits", "free concert access benefits", "a concert access benefit", "the concert access benefit", "(concert access benefit)", "concert access benefit?", "concert access benefit:", "concert access benefits program provided", "concert\u2013access benefit", "a concert access benefits", "the concert access benefits", "free concert access benefits program", "includes concert access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free concert access benefit program", "concert access benefit available", "concert access benefits available", "employee concert access benefits program", "our concert access benefit", "with concert access benefit", "concert access\u2013benefit", "concert access benefit for employees", "concert access benefits for employees", "concert access benefit for all employees", "concert access benefit for staff", "concert access benefits for staff", "concert access benefit for all staff", "concert access benefits for all staff", "concert\u2014access benefit", "concert access\u2014benefit", "concert\u2014access benefits", "concert access\u2014benefits", "concert\u2013access benefits", "concert access\u2013benefits", "concert access-benefits", "concert-access-benefits", "concert access-benefits program", "concert-access benefits program", "concert access benefits for all employees", "concert-access benefit program", "concert-access benefit plan", "concert-access benefits plan", "concert access benefit programs", "concert access benefits programs", "concert access benefits-program", "concert\u2013access benefit program", "concert\u2014access benefit program", "a concert access benefit program", "the concert access benefit program", "a concert access benefits program", "concert\u2013access\u2013benefit", "concert\u2013access\u2013benefits", "concert\u2014access\u2014benefit", "concert access benefit for team", "concert access benefits for team", "concert access benefit for the team", "concert access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("concert access benefit.").must).toEqual(onlySql);
  expect(post("concert  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
