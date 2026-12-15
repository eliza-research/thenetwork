import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["art fair benefit", "art fair benefit program", "art fair provided benefit", "art fair allowance benefit", "art fair stipend benefit", "art fair coverage benefit", "art fair perk benefit program", "art fair access benefit program", "art fair benefit provided", "employee art fair benefit", "art fair benefit program provided", "art fair benefits", "art fair benefit included", "art fair benefit package", "includes art fair benefit", "free art fair benefit", "art fair benefit-program", "art-fair benefit-program", "art fair benefit plan", "art fair benefit offered", "art fair benefits program", "art fair-benefit", "art-fair benefit", "art-fair-benefit", "art fair-benefit program", "art fair benefits package", "employee art fair benefits", "art fair benefits included", "art-fair benefits", "art fair benefits plan", "art fair benefits offered", "includes art fair benefits", "free art fair benefits", "a art fair benefit", "the art fair benefit", "(art fair benefit)", "art fair benefit?", "art fair benefit:", "art fair benefits program provided", "art\u2013fair benefit", "a art fair benefits", "the art fair benefits", "free art fair benefits program", "includes art fair benefit program", "free art fair benefit program", "art fair benefit available", "art fair benefits available", "employee art fair benefits program", "our art fair benefit", "with art fair benefit", "art fair\u2013benefit", "art fair benefit for employees", "art fair benefits for employees", "art fair benefit for all employees", "art fair benefits for all employees", "art fair benefit for staff", "art fair benefits for staff", "art fair benefit for all staff", "art fair benefits for all workers", "art fair benefits for all team members", "art fair benefit for all colleagues", "art fair benefits for all colleagues", "art fair benefit for all teammates", "art fair benefits for all teammates", "art fair benefit for all personnel", "art fair benefits for all personnel", "art fair benefits for all members", "art fair benefit for all members", "art fair benefit program for employees", "art fair benefits program for employees", "art fair benefit plan for staff", "art fair benefits plan for staff", "art fair benefit program for staff", "art fair benefit plan for employees", "art fair benefits program for staff", "art fair benefits plan for employees", "art fair benefit for our staff", "art fair benefits for our staff", "art fair benefit for our team", "art fair benefits for our team", "art fair benefit for our employees", "employee art fair benefit program", "employee art fair benefit plan", "employees art fair benefit program", "staff art fair benefit program", "monthly art fair benefit", "monthly art fair benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["art fair benefits for all staff", "art\u2014fair benefit", "art fair\u2014benefit", "art\u2014fair benefits", "art fair\u2014benefits", "art\u2013fair benefits", "art fair\u2013benefits", "art fair-benefits", "art-fair-benefits", "art fair-benefits program", "art-fair benefits program", "art-fair benefit program", "art-fair benefit plan", "art-fair benefits plan", "art fair benefit programs", "art fair benefits programs", "art fair benefits-program", "art\u2013fair benefit program", "art\u2014fair benefit program", "a art fair benefit program", "the art fair benefit program", "a art fair benefits program", "art\u2013fair\u2013benefit", "art\u2013fair\u2013benefits", "art\u2014fair\u2014benefit", "art fair benefit for team", "art fair benefits for team", "art fair benefit for the team", "art fair benefits for the team", "including art fair benefit", "including art fair benefits", "includes a art fair benefit", "includes the art fair benefit", "including a art fair benefit", "including the art fair benefit", "your art fair benefit", "art fair benefit packages", "art fair benefit plans", "art fair benefits packages", "art fair benefits plans", "art fair benefit for everyone", "art fair benefits for everyone", "art fair benefit for members", "art fair benefit for workers", "art\u2014fair\u2014benefits", "art fair benefit for team members", "art fair benefits for team members", "art fair benefit for the team members", "art fair benefits for the team members", "art fair benefit for all team members", "art fair benefit for colleagues", "art fair benefits for colleagues", "art fair benefit for teammates", "art fair benefits for teammates", "art fair benefits for workers", "art fair benefit for all workers", "art fair benefit for personnel", "art fair benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("art fair benefit.").must).toEqual(onlySql);
  expect(post("art  fair benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
