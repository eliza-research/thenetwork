import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["zoo credit benefit", "zoo credit benefit program", "zoo credit provided benefit", "zoo credit allowance benefit", "zoo credit stipend benefit", "zoo credit coverage benefit", "zoo credit perk benefit program", "zoo credit access benefit program", "zoo credit benefit provided", "employee zoo credit benefit", "zoo credit benefit program provided", "zoo credit benefits", "zoo credit benefit included", "zoo credit benefit package", "includes zoo credit benefit", "free zoo credit benefit", "zoo credit benefit-program", "zoo-credit benefit-program", "zoo credit benefit plan", "zoo credit benefit offered", "zoo credit benefits program", "zoo credit-benefit", "zoo-credit benefit", "zoo-credit-benefit", "zoo credit-benefit program", "zoo credit benefits package", "employee zoo credit benefits", "zoo credit benefits included", "zoo-credit benefits", "zoo credit benefits plan", "zoo credit benefits offered", "includes zoo credit benefits", "free zoo credit benefits", "a zoo credit benefit", "the zoo credit benefit", "(zoo credit benefit)", "zoo credit benefit?", "zoo credit benefit:", "zoo credit benefits program provided", "zoo\u2013credit benefit", "a zoo credit benefits", "the zoo credit benefits", "free zoo credit benefits program", "includes zoo credit benefit program", "free zoo credit benefit program", "zoo credit benefit available", "zoo credit benefits available", "employee zoo credit benefits program", "our zoo credit benefit", "with zoo credit benefit", "zoo credit\u2013benefit", "zoo credit benefit for employees", "zoo credit benefits for employees", "zoo credit benefit for all employees", "zoo credit benefits for all employees", "zoo credit benefit for staff", "zoo credit benefits for staff", "zoo credit benefit for all staff", "zoo credit benefits for all staff", "zoo\u2014credit benefit", "zoo credit\u2014benefit", "zoo\u2014credit benefits", "zoo credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["zoo\u2013credit benefits", "zoo credit\u2013benefits", "zoo credit-benefits", "zoo-credit-benefits", "zoo credit-benefits program", "zoo-credit benefits program", "zoo-credit benefit program", "zoo-credit benefit plan", "zoo-credit benefits plan", "zoo credit benefit programs", "zoo credit benefits programs", "zoo credit benefits-program", "zoo\u2013credit benefit program", "zoo\u2014credit benefit program", "a zoo credit benefit program", "the zoo credit benefit program", "a zoo credit benefits program", "zoo\u2013credit\u2013benefit", "zoo\u2013credit\u2013benefits", "zoo\u2014credit\u2014benefit", "zoo credit benefit for team", "zoo credit benefits for team", "zoo credit benefit for the team", "zoo credit benefits for the team", "including zoo credit benefit", "including zoo credit benefits", "includes a zoo credit benefit", "includes the zoo credit benefit", "including a zoo credit benefit", "including the zoo credit benefit", "your zoo credit benefit", "zoo credit benefit packages", "zoo credit benefit plans", "zoo credit benefits packages", "zoo credit benefits plans", "zoo credit benefit for everyone", "zoo credit benefits for everyone", "zoo credit benefit for members", "zoo credit benefit for workers", "zoo\u2014credit\u2014benefits", "zoo credit benefit for team members", "zoo credit benefits for team members", "zoo credit benefit for the team members", "zoo credit benefits for the team members", "zoo credit benefit for all team members", "zoo credit benefit for colleagues", "zoo credit benefits for colleagues", "zoo credit benefit for teammates", "zoo credit benefits for teammates", "zoo credit benefits for workers", "zoo credit benefit for all workers", "zoo credit benefit for personnel", "zoo credit benefits for personnel", "zoo credit benefits for all workers", "zoo credit benefits for all team members", "zoo credit benefit for all colleagues", "zoo credit benefits for all colleagues", "zoo credit benefit for all teammates", "zoo credit benefits for all teammates", "zoo credit benefit for all personnel", "zoo credit benefits for all personnel", "zoo credit benefits for all members", "zoo credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("zoo credit benefit.").must).toEqual(onlySql);
  expect(post("zoo  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
