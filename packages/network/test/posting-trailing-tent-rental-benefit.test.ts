import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tent rental benefit", "tent rental benefit program", "tent rental provided benefit", "tent rental allowance benefit", "tent rental stipend benefit", "tent rental coverage benefit", "tent rental perk benefit program", "tent rental access benefit program", "tent rental benefit provided", "employee tent rental benefit", "tent rental benefit program provided", "tent rental benefits", "tent rental benefit included", "tent rental benefit package", "includes tent rental benefit", "free tent rental benefit", "tent rental benefit-program", "tent-rental benefit-program", "tent rental benefit plan", "tent rental benefit offered", "tent rental benefits program", "tent rental-benefit", "tent-rental benefit", "tent-rental-benefit", "tent rental-benefit program", "tent rental benefits package", "employee tent rental benefits", "tent rental benefits included", "tent-rental benefits", "tent rental benefits plan", "tent rental benefits offered", "includes tent rental benefits", "free tent rental benefits", "a tent rental benefit", "the tent rental benefit", "(tent rental benefit)", "tent rental benefit?", "tent rental benefit:", "tent rental benefits program provided", "tent\u2013rental benefit", "a tent rental benefits", "the tent rental benefits", "free tent rental benefits program", "includes tent rental benefit program", "free tent rental benefit program", "tent rental benefit available", "tent rental benefits available", "employee tent rental benefits program", "our tent rental benefit", "with tent rental benefit", "tent rental\u2013benefit", "tent rental benefit for employees", "tent rental benefits for employees", "tent rental benefit for all employees", "tent rental benefits for all employees", "tent rental benefit for staff", "tent rental benefits for staff", "tent rental benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tent rental benefits for all staff", "tent\u2014rental benefit", "tent rental\u2014benefit", "tent\u2014rental benefits", "tent rental\u2014benefits", "tent\u2013rental benefits", "tent rental\u2013benefits", "tent rental-benefits", "tent-rental-benefits", "tent rental-benefits program", "tent-rental benefits program", "tent-rental benefit program", "tent-rental benefit plan", "tent-rental benefits plan", "tent rental benefit programs", "tent rental benefits programs", "tent rental benefits-program", "tent\u2013rental benefit program", "tent\u2014rental benefit program", "a tent rental benefit program", "the tent rental benefit program", "a tent rental benefits program", "tent\u2013rental\u2013benefit", "tent\u2013rental\u2013benefits", "tent\u2014rental\u2014benefit", "tent rental benefit for team", "tent rental benefits for team", "tent rental benefit for the team", "tent rental benefits for the team", "including tent rental benefit", "including tent rental benefits", "includes a tent rental benefit", "includes the tent rental benefit", "including a tent rental benefit", "including the tent rental benefit", "your tent rental benefit", "tent rental benefit packages", "tent rental benefit plans", "tent rental benefits packages", "tent rental benefits plans", "tent rental benefit for everyone", "tent rental benefits for everyone", "tent rental benefit for members", "tent rental benefit for workers", "tent\u2014rental\u2014benefits", "tent rental benefit for team members", "tent rental benefits for team members", "tent rental benefit for the team members", "tent rental benefit for all team members", "tent rental benefit for colleagues", "tent rental benefits for colleagues", "tent rental benefit for teammates", "tent rental benefits for teammates", "tent rental benefits for workers", "tent rental benefit for all workers", "tent rental benefit for personnel", "tent rental benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tent rental benefit.").must).toEqual(onlySql);
  expect(post("tent  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
