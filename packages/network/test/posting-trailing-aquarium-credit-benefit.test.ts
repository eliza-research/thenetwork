import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["aquarium credit benefit", "aquarium credit benefit program", "aquarium credit provided benefit", "aquarium credit allowance benefit", "aquarium credit stipend benefit", "aquarium credit coverage benefit", "aquarium credit perk benefit program", "aquarium credit access benefit program", "aquarium credit benefit provided", "employee aquarium credit benefit", "aquarium credit benefit program provided", "aquarium credit benefits", "aquarium credit benefit included", "aquarium credit benefit package", "includes aquarium credit benefit", "free aquarium credit benefit", "aquarium credit benefit-program", "aquarium-credit benefit-program", "aquarium credit benefit plan", "aquarium credit benefit offered", "aquarium credit benefits program", "aquarium credit-benefit", "aquarium-credit benefit", "aquarium-credit-benefit", "aquarium credit-benefit program", "aquarium credit benefits package", "employee aquarium credit benefits", "aquarium credit benefits included", "aquarium-credit benefits", "aquarium credit benefits plan", "aquarium credit benefits offered", "includes aquarium credit benefits", "free aquarium credit benefits", "a aquarium credit benefit", "the aquarium credit benefit", "(aquarium credit benefit)", "aquarium credit benefit?", "aquarium credit benefit:", "aquarium\u2013credit benefit", "a aquarium credit benefits", "the aquarium credit benefits", "free aquarium credit benefits program", "includes aquarium credit benefit program", "free aquarium credit benefit program", "aquarium credit benefit available", "aquarium credit benefits available", "our aquarium credit benefit", "with aquarium credit benefit", "aquarium credit\u2013benefit", "aquarium credit benefit for employees", "aquarium credit benefits for employees", "aquarium credit benefit for staff", "aquarium credit benefits for staff", "aquarium credit benefit for all staff", "aquarium credit benefits for all staff", "aquarium\u2014credit benefit", "aquarium credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["aquarium\u2014credit benefits", "aquarium credit\u2014benefits", "aquarium\u2013credit benefits", "aquarium credit\u2013benefits", "aquarium credit-benefits", "aquarium-credit-benefits", "aquarium credit-benefits program", "aquarium-credit benefits program", "aquarium credit benefit for all employees", "aquarium credit benefits for all employees", "aquarium-credit benefit program", "aquarium-credit benefit plan", "aquarium-credit benefits plan", "aquarium credit benefit programs", "aquarium credit benefits programs", "aquarium credit benefits-program", "aquarium\u2013credit benefit program", "aquarium\u2014credit benefit program", "a aquarium credit benefit program", "the aquarium credit benefit program", "a aquarium credit benefits program", "aquarium\u2013credit\u2013benefit", "aquarium\u2013credit\u2013benefits", "aquarium\u2014credit\u2014benefit", "aquarium credit benefit for team", "aquarium credit benefits for team", "aquarium credit benefit for the team", "aquarium credit benefits for the team", "including aquarium credit benefit", "including aquarium credit benefits", "includes a aquarium credit benefit", "includes the aquarium credit benefit", "including a aquarium credit benefit", "including the aquarium credit benefit", "your aquarium credit benefit", "aquarium credit benefit packages", "aquarium credit benefit plans", "aquarium credit benefits packages", "aquarium credit benefits plans", "aquarium credit benefit for everyone", "aquarium credit benefits for everyone", "aquarium credit benefit for members", "aquarium credit benefit for workers", "aquarium\u2014credit\u2014benefits", "aquarium credit benefit for team members", "aquarium credit benefit for colleagues", "aquarium credit benefits for colleagues", "aquarium credit benefit for teammates", "aquarium credit benefits for teammates", "aquarium credit benefits for workers", "aquarium credit benefit for all workers", "aquarium credit benefit for personnel", "aquarium credit benefits for personnel", "aquarium credit benefits for all workers", "aquarium credit benefits for all members", "aquarium credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("aquarium credit benefit.").must).toEqual(onlySql);
  expect(post("aquarium  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
