import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["aquarium pass benefit", "aquarium pass benefit program", "aquarium pass provided benefit", "aquarium pass allowance benefit", "aquarium pass stipend benefit", "aquarium pass coverage benefit", "aquarium pass perk benefit program", "aquarium pass access benefit program", "aquarium pass benefit provided", "employee aquarium pass benefit", "aquarium pass benefit program provided", "aquarium pass benefits", "aquarium pass benefit included", "aquarium pass benefit package", "includes aquarium pass benefit", "free aquarium pass benefit", "aquarium pass benefit-program", "aquarium-pass benefit-program", "aquarium pass benefit plan", "aquarium pass benefit offered", "aquarium pass benefits program", "aquarium pass-benefit", "aquarium-pass benefit", "aquarium-pass-benefit", "aquarium pass-benefit program", "aquarium pass benefits package", "employee aquarium pass benefits", "aquarium pass benefits included", "aquarium-pass benefits", "aquarium pass benefits plan", "aquarium pass benefits offered", "includes aquarium pass benefits", "free aquarium pass benefits", "a aquarium pass benefit", "the aquarium pass benefit", "(aquarium pass benefit)", "aquarium pass benefit?", "aquarium pass benefit:", "aquarium pass benefits program provided", "aquarium\u2013pass benefit", "a aquarium pass benefits", "the aquarium pass benefits", "free aquarium pass benefits program", "includes aquarium pass benefit program", "free aquarium pass benefit program", "aquarium pass benefit available", "aquarium pass benefits available", "employee aquarium pass benefits program", "our aquarium pass benefit", "with aquarium pass benefit", "aquarium pass\u2013benefit", "aquarium pass benefit for employees", "aquarium pass benefits for employees", "aquarium pass benefit for all employees", "aquarium pass benefits for all employees", "aquarium pass benefit for staff", "aquarium pass benefits for staff", "aquarium pass benefit for all staff", "aquarium pass benefits for all staff", "aquarium\u2014pass benefit", "aquarium pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["aquarium\u2014pass benefits", "aquarium pass\u2014benefits", "aquarium\u2013pass benefits", "aquarium pass\u2013benefits", "aquarium pass-benefits", "aquarium-pass-benefits", "aquarium pass-benefits program", "aquarium-pass benefits program", "aquarium-pass benefit program", "aquarium-pass benefit plan", "aquarium-pass benefits plan", "aquarium pass benefit programs", "aquarium pass benefits programs", "aquarium pass benefits-program", "aquarium\u2013pass benefit program", "aquarium\u2014pass benefit program", "a aquarium pass benefit program", "the aquarium pass benefit program", "a aquarium pass benefits program", "aquarium\u2013pass\u2013benefit", "aquarium\u2013pass\u2013benefits", "aquarium\u2014pass\u2014benefit", "aquarium pass benefit for team", "aquarium pass benefits for team", "aquarium pass benefit for the team", "aquarium pass benefits for the team", "including aquarium pass benefit", "including aquarium pass benefits", "includes a aquarium pass benefit", "includes the aquarium pass benefit", "including a aquarium pass benefit", "including the aquarium pass benefit", "your aquarium pass benefit", "aquarium pass benefit packages", "aquarium pass benefit plans", "aquarium pass benefits packages", "aquarium pass benefits plans", "aquarium pass benefit for everyone", "aquarium pass benefits for everyone", "aquarium pass benefit for members", "aquarium pass benefit for workers", "aquarium\u2014pass\u2014benefits", "aquarium pass benefit for team members", "aquarium pass benefits for team members", "aquarium pass benefit for colleagues", "aquarium pass benefits for colleagues", "aquarium pass benefit for teammates", "aquarium pass benefits for teammates", "aquarium pass benefits for workers", "aquarium pass benefit for all workers", "aquarium pass benefit for personnel", "aquarium pass benefits for personnel", "aquarium pass benefits for all workers", "aquarium pass benefit for all colleagues", "aquarium pass benefit for all teammates", "aquarium pass benefits for all teammates", "aquarium pass benefit for all personnel", "aquarium pass benefits for all personnel", "aquarium pass benefits for all members", "aquarium pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("aquarium pass benefit.").must).toEqual(onlySql);
  expect(post("aquarium  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
