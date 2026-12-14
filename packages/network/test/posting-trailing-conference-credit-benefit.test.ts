import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["conference credit benefit", "conference credit benefit program", "conference credit provided benefit", "conference credit allowance benefit", "conference credit stipend benefit", "conference credit coverage benefit", "conference credit perk benefit program", "conference credit access benefit program", "conference credit benefit provided", "employee conference credit benefit", "conference credit benefits", "conference credit benefit included", "conference credit benefit package", "includes conference credit benefit", "free conference credit benefit", "conference credit benefit-program", "conference-credit benefit-program", "conference credit benefit plan", "conference credit benefit offered", "conference credit benefits program", "conference credit-benefit", "conference-credit benefit", "conference-credit-benefit", "conference credit-benefit program", "conference credit benefits package", "employee conference credit benefits", "conference credit benefits included", "conference-credit benefits", "conference credit benefits plan", "conference credit benefits offered", "includes conference credit benefits", "free conference credit benefits", "a conference credit benefit", "the conference credit benefit", "(conference credit benefit)", "conference credit benefit?", "conference credit benefit:", "conference\u2013credit benefit", "a conference credit benefits", "the conference credit benefits", "free conference credit benefits program", "free conference credit benefit program", "conference credit benefit available", "conference credit benefits available", "our conference credit benefit", "with conference credit benefit", "conference credit\u2013benefit", "conference credit benefit for employees", "conference credit benefits for employees", "conference credit benefit for staff", "conference credit benefits for staff", "conference credit benefit for all staff", "conference credit benefits for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["conference\u2014credit benefit", "conference credit\u2014benefit", "conference\u2014credit benefits", "conference credit\u2014benefits", "conference\u2013credit benefits", "conference credit\u2013benefits", "conference credit-benefits", "conference-credit-benefits", "conference credit-benefits program", "conference-credit benefits program", "conference credit benefit for all employees", "conference credit benefits for all employees", "conference-credit benefit program", "conference-credit benefit plan", "conference-credit benefits plan", "conference credit benefit programs", "conference credit benefits programs", "conference credit benefits-program", "conference\u2013credit benefit program", "conference\u2014credit benefit program", "a conference credit benefit program", "the conference credit benefit program", "a conference credit benefits program", "conference\u2013credit\u2013benefit", "conference\u2013credit\u2013benefits", "conference\u2014credit\u2014benefit", "conference credit benefit for team", "conference credit benefits for team", "conference credit benefit for the team", "conference credit benefits for the team", "including conference credit benefit", "including conference credit benefits", "includes a conference credit benefit", "includes the conference credit benefit", "including a conference credit benefit", "including the conference credit benefit", "your conference credit benefit", "conference credit benefit packages", "conference credit benefit plans", "conference credit benefits packages", "conference credit benefits plans", "conference credit benefit for everyone", "conference credit benefits for everyone", "conference credit benefit for members", "conference credit benefit for workers", "conference\u2014credit\u2014benefits", "conference credit benefit for colleagues", "conference credit benefit for teammates", "conference credit benefits for teammates", "conference credit benefits for workers", "conference credit benefit for personnel", "conference credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("conference credit benefit.").must).toEqual(onlySql);
  expect(post("conference  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
