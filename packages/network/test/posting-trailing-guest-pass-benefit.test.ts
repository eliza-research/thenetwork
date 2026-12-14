import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["guest pass benefit", "guest pass benefit program", "guest pass provided benefit", "guest pass allowance benefit", "guest pass stipend benefit", "guest pass coverage benefit", "guest pass perk benefit program", "guest pass access benefit program", "guest pass benefit provided", "employee guest pass benefit", "guest pass benefit program provided", "guest pass benefits", "guest pass benefit included", "guest pass benefit package", "includes guest pass benefit", "free guest pass benefit", "guest pass benefit-program", "guest-pass benefit-program", "guest pass benefit plan", "guest pass benefit offered", "guest pass benefits program", "guest pass-benefit", "guest-pass benefit", "guest-pass-benefit", "guest pass-benefit program", "guest pass benefits package", "employee guest pass benefits", "guest pass benefits included", "guest-pass benefits", "guest pass benefits plan", "guest pass benefits offered", "includes guest pass benefits", "free guest pass benefits", "a guest pass benefit", "the guest pass benefit", "(guest pass benefit)", "guest pass benefit?", "guest pass benefit:", "guest pass benefits program provided", "guest\u2013pass benefit", "a guest pass benefits", "the guest pass benefits", "free guest pass benefits program", "includes guest pass benefit program", "free guest pass benefit program", "guest pass benefit available", "guest pass benefits available", "employee guest pass benefits program", "our guest pass benefit", "with guest pass benefit", "guest pass\u2013benefit", "guest pass benefit for employees", "guest pass benefit for team members", "guest pass benefits for team members", "guest pass benefit for the team members", "guest pass benefits for the team members", "guest pass benefit for all team members", "guest pass benefit for colleagues", "guest pass benefits for colleagues", "guest pass benefit for teammates", "guest pass benefits for teammates", "guest pass benefits for workers", "guest pass benefit for all workers", "guest pass benefit for personnel", "guest pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["guest pass benefits for employees", "guest pass benefit for all employees", "guest pass benefits for all employees", "guest pass benefit for staff", "guest pass benefits for staff", "guest pass benefit for all staff", "guest pass benefits for all staff", "guest\u2014pass benefit", "guest pass\u2014benefit", "guest\u2014pass benefits", "guest pass\u2014benefits", "guest\u2013pass benefits", "guest pass\u2013benefits", "guest pass-benefits", "guest-pass-benefits", "guest pass-benefits program", "guest-pass benefits program", "guest-pass benefit program", "guest-pass benefit plan", "guest-pass benefits plan", "guest pass benefit programs", "guest pass benefits programs", "guest pass benefits-program", "guest\u2013pass benefit program", "guest\u2014pass benefit program", "a guest pass benefit program", "the guest pass benefit program", "a guest pass benefits program", "guest\u2013pass\u2013benefit", "guest\u2013pass\u2013benefits", "guest\u2014pass\u2014benefit", "guest pass benefit for team", "guest pass benefits for team", "guest pass benefit for the team", "guest pass benefits for the team", "including guest pass benefit", "including guest pass benefits", "includes a guest pass benefit", "includes the guest pass benefit", "including a guest pass benefit", "including the guest pass benefit", "your guest pass benefit", "guest pass benefit packages", "guest pass benefit plans", "guest pass benefits packages", "guest pass benefits plans", "guest pass benefit for everyone", "guest pass benefits for everyone", "guest pass benefit for members", "guest pass benefit for workers", "guest\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("guest pass benefit.").must).toEqual(onlySql);
  expect(post("guest  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
