import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["theatre pass benefit", "theatre pass benefit program", "theatre pass provided benefit", "theatre pass allowance benefit", "theatre pass stipend benefit", "theatre pass coverage benefit", "theatre pass perk benefit program", "theatre pass access benefit program", "theatre pass benefit provided", "employee theatre pass benefit", "theatre pass benefit program provided", "theatre pass benefits", "theatre pass benefit included", "theatre pass benefit package", "includes theatre pass benefit", "free theatre pass benefit", "theatre pass benefit-program", "theatre-pass benefit-program", "theatre pass benefit plan", "theatre pass benefit offered", "theatre pass benefits program", "theatre pass-benefit", "theatre-pass benefit", "theatre-pass-benefit", "theatre pass-benefit program", "theatre pass benefits package", "employee theatre pass benefits", "theatre pass benefits included", "theatre-pass benefits", "theatre pass benefits plan", "theatre pass benefits offered", "includes theatre pass benefits", "free theatre pass benefits", "a theatre pass benefit", "the theatre pass benefit", "(theatre pass benefit)", "theatre pass benefit?", "theatre pass benefit:", "theatre pass benefits program provided", "theatre\u2013pass benefit", "a theatre pass benefits", "the theatre pass benefits", "free theatre pass benefits program", "includes theatre pass benefit program", "free theatre pass benefit program", "theatre pass benefit available", "theatre pass benefits available", "employee theatre pass benefits program", "our theatre pass benefit", "with theatre pass benefit", "theatre pass\u2013benefit", "theatre pass benefit for employees", "theatre pass benefits for employees", "theatre pass benefit for all employees", "theatre pass benefits for all employees", "theatre pass benefit for staff", "theatre pass benefits for staff", "theatre pass benefit for all staff", "theatre pass benefits for all staff", "theatre\u2014pass benefit", "theatre pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["theatre\u2014pass benefits", "theatre pass\u2014benefits", "theatre\u2013pass benefits", "theatre pass\u2013benefits", "theatre pass-benefits", "theatre-pass-benefits", "theatre pass-benefits program", "theatre-pass benefits program", "theatre-pass benefit program", "theatre-pass benefit plan", "theatre-pass benefits plan", "theatre pass benefit programs", "theatre pass benefits programs", "theatre pass benefits-program", "theatre\u2013pass benefit program", "theatre\u2014pass benefit program", "a theatre pass benefit program", "the theatre pass benefit program", "a theatre pass benefits program", "theatre\u2013pass\u2013benefit", "theatre\u2013pass\u2013benefits", "theatre\u2014pass\u2014benefit", "theatre pass benefit for team", "theatre pass benefits for team", "theatre pass benefit for the team", "theatre pass benefits for the team", "including theatre pass benefit", "including theatre pass benefits", "includes a theatre pass benefit", "includes the theatre pass benefit", "including a theatre pass benefit", "including the theatre pass benefit", "your theatre pass benefit", "theatre pass benefit packages", "theatre pass benefit plans", "theatre pass benefits packages", "theatre pass benefits plans", "theatre pass benefit for everyone", "theatre pass benefits for everyone", "theatre pass benefit for members", "theatre pass benefit for workers", "theatre\u2014pass\u2014benefits", "theatre pass benefit for team members", "theatre pass benefits for team members", "theatre pass benefit for colleagues", "theatre pass benefits for colleagues", "theatre pass benefit for teammates", "theatre pass benefits for teammates", "theatre pass benefits for workers", "theatre pass benefit for all workers", "theatre pass benefit for personnel", "theatre pass benefits for personnel", "theatre pass benefits for all workers", "theatre pass benefit for all colleagues", "theatre pass benefits for all colleagues", "theatre pass benefit for all teammates", "theatre pass benefits for all teammates", "theatre pass benefit for all personnel", "theatre pass benefits for all personnel", "theatre pass benefits for all members", "theatre pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("theatre pass benefit.").must).toEqual(onlySql);
  expect(post("theatre  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
