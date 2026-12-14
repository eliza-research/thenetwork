import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["park pass benefit", "park pass benefit program", "park pass provided benefit", "park pass allowance benefit", "park pass stipend benefit", "park pass coverage benefit", "park pass perk benefit program", "park pass access benefit program", "park pass benefit provided", "employee park pass benefit", "park pass benefit program provided", "park pass benefits", "park pass benefit included", "park pass benefit package", "includes park pass benefit", "free park pass benefit", "park pass benefit-program", "park-pass benefit-program", "park pass benefit plan", "park pass benefit offered", "park pass benefits program", "park pass-benefit", "park-pass benefit", "park-pass-benefit", "park pass-benefit program", "park pass benefits package", "employee park pass benefits", "park pass benefits included", "park-pass benefits", "park pass benefits plan", "park pass benefits offered", "includes park pass benefits", "free park pass benefits", "a park pass benefit", "the park pass benefit", "(park pass benefit)", "park pass benefit?", "park pass benefit:", "park pass benefits program provided", "park\u2013pass benefit", "a park pass benefits", "the park pass benefits", "free park pass benefits program", "includes park pass benefit program", "free park pass benefit program", "park pass benefit available", "park pass benefits available", "employee park pass benefits program", "our park pass benefit", "with park pass benefit", "park pass\u2013benefit", "park pass benefit for employees", "park pass benefits for employees", "park pass benefit for all employees", "park pass benefits for all employees", "park pass benefit for staff", "park pass benefits for staff", "park pass benefit for all staff", "park pass benefits for all staff", "park\u2014pass benefit", "park pass\u2014benefit", "park\u2014pass benefits", "park pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["park\u2013pass benefits", "park pass\u2013benefits", "park pass-benefits", "park-pass-benefits", "park pass-benefits program", "park-pass benefits program", "park-pass benefit program", "park-pass benefit plan", "park-pass benefits plan", "park pass benefit programs", "park pass benefits programs", "park pass benefits-program", "park\u2013pass benefit program", "park\u2014pass benefit program", "a park pass benefit program", "the park pass benefit program", "a park pass benefits program", "park\u2013pass\u2013benefit", "park\u2013pass\u2013benefits", "park\u2014pass\u2014benefit", "park pass benefit for team", "park pass benefits for team", "park pass benefit for the team", "park pass benefits for the team", "including park pass benefit", "including park pass benefits", "includes a park pass benefit", "includes the park pass benefit", "including a park pass benefit", "including the park pass benefit", "your park pass benefit", "park pass benefit packages", "park pass benefit plans", "park pass benefits packages", "park pass benefits plans", "park pass benefit for everyone", "park pass benefits for everyone", "park pass benefit for members", "park pass benefit for workers", "park\u2014pass\u2014benefits", "park pass benefit for team members", "park pass benefits for team members", "park pass benefit for the team members", "park pass benefits for the team members", "park pass benefit for all team members", "park pass benefit for colleagues", "park pass benefits for colleagues", "park pass benefit for teammates", "park pass benefits for teammates", "park pass benefits for workers", "park pass benefit for all workers", "park pass benefit for personnel", "park pass benefits for personnel", "park pass benefits for all workers", "park pass benefits for all team members", "park pass benefit for all colleagues", "park pass benefits for all colleagues", "park pass benefit for all teammates", "park pass benefits for all teammates", "park pass benefit for all personnel", "park pass benefits for all personnel", "park pass benefits for all members", "park pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("park pass benefit.").must).toEqual(onlySql);
  expect(post("park  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
