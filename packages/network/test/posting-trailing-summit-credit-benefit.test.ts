import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["summit credit benefit", "summit credit benefit program", "summit credit provided benefit", "summit credit allowance benefit", "summit credit stipend benefit", "summit credit coverage benefit", "summit credit perk benefit program", "summit credit access benefit program", "summit credit benefit provided", "employee summit credit benefit", "summit credit benefit program provided", "summit credit benefits", "summit credit benefit included", "summit credit benefit package", "includes summit credit benefit", "free summit credit benefit", "summit credit benefit-program", "summit-credit benefit-program", "summit credit benefit plan", "summit credit benefit offered", "summit credit benefits program", "summit credit-benefit", "summit-credit benefit", "summit-credit-benefit", "summit credit-benefit program", "summit credit benefits package", "employee summit credit benefits", "summit credit benefits included", "summit-credit benefits", "summit credit benefits plan", "summit credit benefits offered", "includes summit credit benefits", "free summit credit benefits", "a summit credit benefit", "the summit credit benefit", "(summit credit benefit)", "summit credit benefit?", "summit credit benefit:", "summit credit benefits program provided", "summit\u2013credit benefit", "a summit credit benefits", "the summit credit benefits", "free summit credit benefits program", "includes summit credit benefit program", "free summit credit benefit program", "summit credit benefit available", "summit credit benefits available", "employee summit credit benefits program", "our summit credit benefit", "with summit credit benefit", "summit credit\u2013benefit", "summit credit benefit for employees", "summit credit benefits for employees", "summit credit benefit for all employees", "summit credit benefits for all employees", "summit credit benefit for staff", "summit credit benefits for staff", "summit credit benefit for all staff", "summit credit benefits for all staff", "summit\u2014credit benefit", "summit credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["summit\u2014credit benefits", "summit credit\u2014benefits", "summit\u2013credit benefits", "summit credit\u2013benefits", "summit credit-benefits", "summit-credit-benefits", "summit credit-benefits program", "summit-credit benefits program", "summit-credit benefit program", "summit-credit benefit plan", "summit-credit benefits plan", "summit credit benefit programs", "summit credit benefits programs", "summit credit benefits-program", "summit\u2013credit benefit program", "summit\u2014credit benefit program", "a summit credit benefit program", "the summit credit benefit program", "a summit credit benefits program", "summit\u2013credit\u2013benefit", "summit\u2013credit\u2013benefits", "summit\u2014credit\u2014benefit", "summit credit benefit for team", "summit credit benefits for team", "summit credit benefit for the team", "summit credit benefits for the team", "including summit credit benefit", "including summit credit benefits", "includes a summit credit benefit", "includes the summit credit benefit", "including a summit credit benefit", "including the summit credit benefit", "your summit credit benefit", "summit credit benefit packages", "summit credit benefit plans", "summit credit benefits packages", "summit credit benefits plans", "summit credit benefit for everyone", "summit credit benefits for everyone", "summit credit benefit for members", "summit credit benefit for workers", "summit\u2014credit\u2014benefits", "summit credit benefit for team members", "summit credit benefits for team members", "summit credit benefit for colleagues", "summit credit benefits for colleagues", "summit credit benefit for teammates", "summit credit benefits for teammates", "summit credit benefits for workers", "summit credit benefit for all workers", "summit credit benefit for personnel", "summit credit benefits for personnel", "summit credit benefits for all workers", "summit credit benefit for all colleagues", "summit credit benefit for all teammates", "summit credit benefits for all teammates", "summit credit benefit for all personnel", "summit credit benefits for all personnel", "summit credit benefits for all members", "summit credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("summit credit benefit.").must).toEqual(onlySql);
  expect(post("summit  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
