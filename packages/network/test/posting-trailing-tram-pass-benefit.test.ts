import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tram pass benefit", "tram pass benefit program", "tram pass provided benefit", "tram pass allowance benefit", "tram pass stipend benefit", "tram pass coverage benefit", "tram pass perk benefit program", "tram pass access benefit program", "tram pass benefit provided", "employee tram pass benefit", "tram pass benefit program provided", "tram pass benefits", "tram pass benefit included", "tram pass benefit package", "includes tram pass benefit", "free tram pass benefit", "tram pass benefit-program", "tram-pass benefit-program", "tram pass benefit plan", "tram pass benefit offered", "tram pass benefits program", "tram pass-benefit", "tram-pass benefit", "tram-pass-benefit", "tram pass-benefit program", "tram pass benefits package", "employee tram pass benefits", "tram pass benefits included", "tram-pass benefits", "tram pass benefits plan", "tram pass benefits offered", "includes tram pass benefits", "free tram pass benefits", "a tram pass benefit", "the tram pass benefit", "(tram pass benefit)", "tram pass benefit?", "tram pass benefit:", "tram pass benefits program provided", "tram\u2013pass benefit", "a tram pass benefits", "the tram pass benefits", "free tram pass benefits program", "includes tram pass benefit program", "free tram pass benefit program", "tram pass benefit available", "tram pass benefits available", "employee tram pass benefits program", "our tram pass benefit", "with tram pass benefit", "tram pass\u2013benefit", "tram pass benefit for employees", "tram pass benefits for employees", "tram pass benefit for all employees", "tram pass benefits for all employees", "tram pass benefit for staff", "tram pass benefits for staff", "tram pass benefit for all staff", "tram pass benefits for all staff", "tram\u2014pass benefit", "tram pass\u2014benefit", "tram\u2014pass benefits", "tram pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tram\u2013pass benefits", "tram pass\u2013benefits", "tram pass-benefits", "tram-pass-benefits", "tram pass-benefits program", "tram-pass benefits program", "tram-pass benefit program", "tram-pass benefit plan", "tram-pass benefits plan", "tram pass benefit programs", "tram pass benefits programs", "tram pass benefits-program", "tram\u2013pass benefit program", "tram\u2014pass benefit program", "a tram pass benefit program", "the tram pass benefit program", "a tram pass benefits program", "tram\u2013pass\u2013benefit", "tram\u2013pass\u2013benefits", "tram\u2014pass\u2014benefit", "tram pass benefit for team", "tram pass benefits for team", "tram pass benefit for the team", "tram pass benefits for the team", "including tram pass benefit", "including tram pass benefits", "includes a tram pass benefit", "includes the tram pass benefit", "including a tram pass benefit", "including the tram pass benefit", "your tram pass benefit", "tram pass benefit packages", "tram pass benefit plans", "tram pass benefits packages", "tram pass benefits plans", "tram pass benefit for everyone", "tram pass benefits for everyone", "tram pass benefit for members", "tram pass benefit for workers", "tram\u2014pass\u2014benefits", "tram pass benefit for team members", "tram pass benefits for team members", "tram pass benefit for the team members", "tram pass benefits for the team members", "tram pass benefit for all team members", "tram pass benefit for colleagues", "tram pass benefits for colleagues", "tram pass benefit for teammates", "tram pass benefits for teammates", "tram pass benefits for workers", "tram pass benefit for all workers", "tram pass benefit for personnel", "tram pass benefits for personnel", "tram pass benefits for all workers", "tram pass benefits for all team members", "tram pass benefit for all colleagues", "tram pass benefits for all colleagues", "tram pass benefit for all teammates", "tram pass benefits for all teammates", "tram pass benefit for all personnel", "tram pass benefits for all personnel", "tram pass benefits for all members", "tram pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tram pass benefit.").must).toEqual(onlySql);
  expect(post("tram  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
