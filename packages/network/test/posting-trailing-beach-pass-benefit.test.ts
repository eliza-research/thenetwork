import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["beach pass benefit", "beach pass benefit program", "beach pass provided benefit", "beach pass allowance benefit", "beach pass stipend benefit", "beach pass coverage benefit", "beach pass perk benefit program", "beach pass access benefit program", "beach pass benefit provided", "employee beach pass benefit", "beach pass benefit program provided", "beach pass benefits", "beach pass benefit included", "beach pass benefit package", "includes beach pass benefit", "free beach pass benefit", "beach pass benefit-program", "beach-pass benefit-program", "beach pass benefit plan", "beach pass benefit offered", "beach pass benefits program", "beach pass-benefit", "beach-pass benefit", "beach-pass-benefit", "beach pass-benefit program", "beach pass benefits package", "employee beach pass benefits", "beach pass benefits included", "beach-pass benefits", "beach pass benefits plan", "beach pass benefits offered", "includes beach pass benefits", "free beach pass benefits", "a beach pass benefit", "the beach pass benefit", "(beach pass benefit)", "beach pass benefit?", "beach pass benefit:", "beach pass benefits program provided", "beach\u2013pass benefit", "a beach pass benefits", "the beach pass benefits", "free beach pass benefits program", "includes beach pass benefit program", "free beach pass benefit program", "beach pass benefit available", "beach pass benefits available", "employee beach pass benefits program", "our beach pass benefit", "with beach pass benefit", "beach pass\u2013benefit", "beach pass benefit for employees", "beach pass benefits for employees", "beach pass benefit for all employees", "beach pass benefits for all employees", "beach pass benefit for staff", "beach pass benefits for staff", "beach pass benefit for all staff", "beach pass benefits for all staff", "beach\u2014pass benefit", "beach pass\u2014benefit", "beach\u2014pass benefits", "beach pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["beach\u2013pass benefits", "beach pass\u2013benefits", "beach pass-benefits", "beach-pass-benefits", "beach pass-benefits program", "beach-pass benefits program", "beach-pass benefit program", "beach-pass benefit plan", "beach-pass benefits plan", "beach pass benefit programs", "beach pass benefits programs", "beach pass benefits-program", "beach\u2013pass benefit program", "beach\u2014pass benefit program", "a beach pass benefit program", "the beach pass benefit program", "a beach pass benefits program", "beach\u2013pass\u2013benefit", "beach\u2013pass\u2013benefits", "beach\u2014pass\u2014benefit", "beach pass benefit for team", "beach pass benefits for team", "beach pass benefit for the team", "beach pass benefits for the team", "including beach pass benefit", "including beach pass benefits", "includes a beach pass benefit", "includes the beach pass benefit", "including a beach pass benefit", "including the beach pass benefit", "your beach pass benefit", "beach pass benefit packages", "beach pass benefit plans", "beach pass benefits packages", "beach pass benefits plans", "beach pass benefit for everyone", "beach pass benefits for everyone", "beach pass benefit for members", "beach pass benefit for workers", "beach\u2014pass\u2014benefits", "beach pass benefit for team members", "beach pass benefits for team members", "beach pass benefit for the team members", "beach pass benefits for the team members", "beach pass benefit for all team members", "beach pass benefit for colleagues", "beach pass benefits for colleagues", "beach pass benefit for teammates", "beach pass benefits for teammates", "beach pass benefits for workers", "beach pass benefit for all workers", "beach pass benefit for personnel", "beach pass benefits for personnel", "beach pass benefits for all workers", "beach pass benefits for all team members", "beach pass benefit for all colleagues", "beach pass benefits for all colleagues", "beach pass benefit for all teammates", "beach pass benefits for all teammates", "beach pass benefit for all personnel", "beach pass benefits for all personnel", "beach pass benefits for all members", "beach pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("beach pass benefit.").must).toEqual(onlySql);
  expect(post("beach  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
