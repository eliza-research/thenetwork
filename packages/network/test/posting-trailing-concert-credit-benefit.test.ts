import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["concert credit benefit", "concert credit benefit program", "concert credit provided benefit", "concert credit allowance benefit", "concert credit stipend benefit", "concert credit coverage benefit", "concert credit perk benefit program", "concert credit access benefit program", "concert credit benefit provided", "employee concert credit benefit", "concert credit benefit program provided", "concert credit benefits", "concert credit benefit included", "concert credit benefit package", "includes concert credit benefit", "free concert credit benefit", "concert credit benefit-program", "concert-credit benefit-program", "concert credit benefit plan", "concert credit benefit offered", "concert credit benefits program", "concert credit-benefit", "concert-credit benefit", "concert-credit-benefit", "concert credit-benefit program", "concert credit benefits package", "employee concert credit benefits", "concert credit benefits included", "concert-credit benefits", "concert credit benefits plan", "concert credit benefits offered", "includes concert credit benefits", "free concert credit benefits", "a concert credit benefit", "the concert credit benefit", "(concert credit benefit)", "concert credit benefit?", "concert credit benefit:", "concert credit benefits program provided", "concert\u2013credit benefit", "a concert credit benefits", "the concert credit benefits", "free concert credit benefits program", "includes concert credit benefit program", "free concert credit benefit program", "concert credit benefit available", "concert credit benefits available", "employee concert credit benefits program", "our concert credit benefit", "with concert credit benefit", "concert credit\u2013benefit", "concert credit benefit for employees", "concert credit benefits for employees", "concert credit benefit for all employees", "concert credit benefit for staff", "concert credit benefits for staff", "concert credit benefit for all staff", "concert credit benefits for all staff", "concert\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["concert credit\u2014benefit", "concert\u2014credit benefits", "concert credit\u2014benefits", "concert\u2013credit benefits", "concert credit\u2013benefits", "concert credit-benefits", "concert-credit-benefits", "concert credit-benefits program", "concert-credit benefits program", "concert credit benefits for all employees", "concert-credit benefit program", "concert-credit benefit plan", "concert-credit benefits plan", "concert credit benefit programs", "concert credit benefits programs", "concert credit benefits-program", "concert\u2013credit benefit program", "concert\u2014credit benefit program", "a concert credit benefit program", "the concert credit benefit program", "a concert credit benefits program", "concert\u2013credit\u2013benefit", "concert\u2013credit\u2013benefits", "concert\u2014credit\u2014benefit", "concert credit benefit for team", "concert credit benefits for team", "concert credit benefit for the team", "concert credit benefits for the team", "including concert credit benefit", "including concert credit benefits", "includes a concert credit benefit", "includes the concert credit benefit", "including a concert credit benefit", "including the concert credit benefit", "your concert credit benefit", "concert credit benefit packages", "concert credit benefit plans", "concert credit benefits packages", "concert credit benefits plans", "concert credit benefit for everyone", "concert credit benefits for everyone", "concert credit benefit for members", "concert credit benefit for workers", "concert\u2014credit\u2014benefits", "concert credit benefit for team members", "concert credit benefits for team members", "concert credit benefit for colleagues", "concert credit benefits for colleagues", "concert credit benefit for teammates", "concert credit benefits for teammates", "concert credit benefits for workers", "concert credit benefit for all workers", "concert credit benefit for personnel", "concert credit benefits for personnel", "concert credit benefits for all workers", "concert credit benefit for all teammates", "concert credit benefit for all personnel", "concert credit benefits for all members", "concert credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("concert credit benefit.").must).toEqual(onlySql);
  expect(post("concert  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
