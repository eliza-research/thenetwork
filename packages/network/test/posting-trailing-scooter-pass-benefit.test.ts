import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["scooter pass benefit", "scooter pass benefit program", "scooter pass provided benefit", "scooter pass allowance benefit", "scooter pass stipend benefit", "scooter pass coverage benefit", "scooter pass perk benefit program", "scooter pass access benefit program", "scooter pass benefit provided", "employee scooter pass benefit", "scooter pass benefit program provided", "scooter pass benefits", "scooter pass benefit included", "scooter pass benefit package", "includes scooter pass benefit", "free scooter pass benefit", "scooter pass benefit-program", "scooter-pass benefit-program", "scooter pass benefit plan", "scooter pass benefit offered", "scooter pass benefits program", "scooter pass-benefit", "scooter-pass benefit", "scooter-pass-benefit", "scooter pass-benefit program", "scooter pass benefits package", "employee scooter pass benefits", "scooter pass benefits included", "scooter-pass benefits", "scooter pass benefits plan", "scooter pass benefits offered", "includes scooter pass benefits", "free scooter pass benefits", "a scooter pass benefit", "the scooter pass benefit", "(scooter pass benefit)", "scooter pass benefit?", "scooter pass benefit:", "scooter pass benefits program provided", "scooter\u2013pass benefit", "a scooter pass benefits", "the scooter pass benefits", "free scooter pass benefits program", "includes scooter pass benefit program", "free scooter pass benefit program", "scooter pass benefit available", "scooter pass benefits available", "employee scooter pass benefits program", "our scooter pass benefit", "with scooter pass benefit", "scooter pass\u2013benefit", "scooter pass benefit for employees", "scooter pass benefits for employees", "scooter pass benefit for all employees", "scooter pass benefits for all employees", "scooter pass benefit for staff", "scooter pass benefits for staff", "scooter pass benefit for all staff", "scooter pass benefits for all staff", "scooter\u2014pass benefit", "scooter pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["scooter\u2014pass benefits", "scooter pass\u2014benefits", "scooter\u2013pass benefits", "scooter pass\u2013benefits", "scooter pass-benefits", "scooter-pass-benefits", "scooter pass-benefits program", "scooter-pass benefits program", "scooter-pass benefit program", "scooter-pass benefit plan", "scooter-pass benefits plan", "scooter pass benefit programs", "scooter pass benefits programs", "scooter pass benefits-program", "scooter\u2013pass benefit program", "scooter\u2014pass benefit program", "a scooter pass benefit program", "the scooter pass benefit program", "a scooter pass benefits program", "scooter\u2013pass\u2013benefit", "scooter\u2013pass\u2013benefits", "scooter\u2014pass\u2014benefit", "scooter pass benefit for team", "scooter pass benefits for team", "scooter pass benefit for the team", "scooter pass benefits for the team", "including scooter pass benefit", "including scooter pass benefits", "includes a scooter pass benefit", "includes the scooter pass benefit", "including a scooter pass benefit", "including the scooter pass benefit", "your scooter pass benefit", "scooter pass benefit packages", "scooter pass benefit plans", "scooter pass benefits packages", "scooter pass benefits plans", "scooter pass benefit for everyone", "scooter pass benefits for everyone", "scooter pass benefit for members", "scooter pass benefit for workers", "scooter\u2014pass\u2014benefits", "scooter pass benefit for team members", "scooter pass benefits for team members", "scooter pass benefit for colleagues", "scooter pass benefits for colleagues", "scooter pass benefit for teammates", "scooter pass benefits for teammates", "scooter pass benefits for workers", "scooter pass benefit for all workers", "scooter pass benefit for personnel", "scooter pass benefits for personnel", "scooter pass benefits for all workers", "scooter pass benefit for all colleagues", "scooter pass benefits for all colleagues", "scooter pass benefit for all teammates", "scooter pass benefits for all teammates", "scooter pass benefit for all personnel", "scooter pass benefits for all personnel", "scooter pass benefits for all members", "scooter pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("scooter pass benefit.").must).toEqual(onlySql);
  expect(post("scooter  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
