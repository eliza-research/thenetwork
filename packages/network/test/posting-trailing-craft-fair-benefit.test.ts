import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["craft fair benefit", "craft fair benefit program", "craft fair provided benefit", "craft fair allowance benefit", "craft fair stipend benefit", "craft fair coverage benefit", "craft fair perk benefit program", "craft fair access benefit program", "craft fair benefit provided", "employee craft fair benefit", "craft fair benefit program provided", "craft fair benefits", "craft fair benefit included", "craft fair benefit package", "includes craft fair benefit", "free craft fair benefit", "craft fair benefit-program", "craft-fair benefit-program", "craft fair benefit plan", "craft fair benefit offered", "craft fair benefits program", "craft fair-benefit", "craft-fair benefit", "craft-fair-benefit", "craft fair-benefit program", "craft fair benefits package", "employee craft fair benefits", "craft fair benefits included", "craft-fair benefits", "craft fair benefits plan", "craft fair benefits offered", "includes craft fair benefits", "free craft fair benefits", "a craft fair benefit", "the craft fair benefit", "(craft fair benefit)", "craft fair benefit?", "craft fair benefit:", "craft fair benefits program provided", "craft\u2013fair benefit", "a craft fair benefits", "the craft fair benefits", "free craft fair benefits program", "includes craft fair benefit program", "free craft fair benefit program", "craft fair benefit available", "craft fair benefits available", "employee craft fair benefits program", "our craft fair benefit", "with craft fair benefit", "craft fair\u2013benefit", "craft fair benefit for employees", "craft fair benefits for employees", "craft fair benefit for all employees", "craft fair benefits for all employees", "craft fair benefit for staff", "craft fair benefits for staff", "craft fair benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["craft fair benefits for all staff", "craft\u2014fair benefit", "craft fair\u2014benefit", "craft\u2014fair benefits", "craft fair\u2014benefits", "craft\u2013fair benefits", "craft fair\u2013benefits", "craft fair-benefits", "craft-fair-benefits", "craft fair-benefits program", "craft-fair benefits program", "craft-fair benefit program", "craft-fair benefit plan", "craft-fair benefits plan", "craft fair benefit programs", "craft fair benefits programs", "craft fair benefits-program", "craft\u2013fair benefit program", "craft\u2014fair benefit program", "a craft fair benefit program", "the craft fair benefit program", "a craft fair benefits program", "craft\u2013fair\u2013benefit", "craft\u2013fair\u2013benefits", "craft\u2014fair\u2014benefit", "craft fair benefit for team", "craft fair benefits for team", "craft fair benefit for the team", "craft fair benefits for the team", "including craft fair benefit", "including craft fair benefits", "includes a craft fair benefit", "includes the craft fair benefit", "including a craft fair benefit", "including the craft fair benefit", "your craft fair benefit", "craft fair benefit packages", "craft fair benefit plans", "craft fair benefits packages", "craft fair benefits plans", "craft fair benefit for everyone", "craft fair benefits for everyone", "craft fair benefit for members", "craft fair benefit for workers", "craft\u2014fair\u2014benefits", "craft fair benefit for team members", "craft fair benefits for team members", "craft fair benefit for the team members", "craft fair benefits for the team members", "craft fair benefit for all team members", "craft fair benefit for colleagues", "craft fair benefits for colleagues", "craft fair benefit for teammates", "craft fair benefits for teammates", "craft fair benefits for workers", "craft fair benefit for all workers", "craft fair benefit for personnel", "craft fair benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("craft fair benefit.").must).toEqual(onlySql);
  expect(post("craft  fair benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
