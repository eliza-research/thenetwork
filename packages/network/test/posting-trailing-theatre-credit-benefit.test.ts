import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["theatre credit benefit", "theatre credit benefit program", "theatre credit provided benefit", "theatre credit allowance benefit", "theatre credit stipend benefit", "theatre credit coverage benefit", "theatre credit perk benefit program", "theatre credit access benefit program", "theatre credit benefit provided", "employee theatre credit benefit", "theatre credit benefit program provided", "theatre credit benefits", "theatre credit benefit included", "theatre credit benefit package", "includes theatre credit benefit", "free theatre credit benefit", "theatre credit benefit-program", "theatre-credit benefit-program", "theatre credit benefit plan", "theatre credit benefit offered", "theatre credit benefits program", "theatre credit-benefit", "theatre-credit benefit", "theatre-credit-benefit", "theatre credit-benefit program", "theatre credit benefits package", "employee theatre credit benefits", "theatre credit benefits included", "theatre-credit benefits", "theatre credit benefits plan", "theatre credit benefits offered", "includes theatre credit benefits", "free theatre credit benefits", "a theatre credit benefit", "the theatre credit benefit", "(theatre credit benefit)", "theatre credit benefit?", "theatre credit benefit:", "theatre credit benefits program provided", "theatre\u2013credit benefit", "a theatre credit benefits", "the theatre credit benefits", "free theatre credit benefits program", "includes theatre credit benefit program", "free theatre credit benefit program", "theatre credit benefit available", "theatre credit benefits available", "employee theatre credit benefits program", "our theatre credit benefit", "with theatre credit benefit", "theatre credit\u2013benefit", "theatre credit benefit for employees", "theatre credit benefits for employees", "theatre credit benefit for all employees", "theatre credit benefit for staff", "theatre credit benefits for staff", "theatre credit benefit for all staff", "theatre credit benefits for all staff", "theatre\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["theatre credit\u2014benefit", "theatre\u2014credit benefits", "theatre credit\u2014benefits", "theatre\u2013credit benefits", "theatre credit\u2013benefits", "theatre credit-benefits", "theatre-credit-benefits", "theatre credit-benefits program", "theatre-credit benefits program", "theatre credit benefits for all employees", "theatre-credit benefit program", "theatre-credit benefit plan", "theatre-credit benefits plan", "theatre credit benefit programs", "theatre credit benefits programs", "theatre credit benefits-program", "theatre\u2013credit benefit program", "theatre\u2014credit benefit program", "a theatre credit benefit program", "the theatre credit benefit program", "a theatre credit benefits program", "theatre\u2013credit\u2013benefit", "theatre\u2013credit\u2013benefits", "theatre\u2014credit\u2014benefit", "theatre credit benefit for team", "theatre credit benefits for team", "theatre credit benefit for the team", "theatre credit benefits for the team", "including theatre credit benefit", "including theatre credit benefits", "includes a theatre credit benefit", "includes the theatre credit benefit", "including a theatre credit benefit", "including the theatre credit benefit", "your theatre credit benefit", "theatre credit benefit packages", "theatre credit benefit plans", "theatre credit benefits packages", "theatre credit benefits plans", "theatre credit benefit for everyone", "theatre credit benefits for everyone", "theatre credit benefit for members", "theatre credit benefit for workers", "theatre\u2014credit\u2014benefits", "theatre credit benefit for team members", "theatre credit benefits for team members", "theatre credit benefit for colleagues", "theatre credit benefits for colleagues", "theatre credit benefit for teammates", "theatre credit benefits for teammates", "theatre credit benefits for workers", "theatre credit benefit for all workers", "theatre credit benefit for personnel", "theatre credit benefits for personnel", "theatre credit benefits for all workers", "theatre credit benefit for all teammates", "theatre credit benefit for all personnel", "theatre credit benefits for all members", "theatre credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("theatre credit benefit.").must).toEqual(onlySql);
  expect(post("theatre  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
