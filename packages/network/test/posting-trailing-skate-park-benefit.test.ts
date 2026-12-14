import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["skate park benefit", "skate park benefit program", "skate park provided benefit", "skate park allowance benefit", "skate park stipend benefit", "skate park coverage benefit", "skate park perk benefit program", "skate park access benefit program", "skate park benefit provided", "employee skate park benefit", "skate park benefit program provided", "skate park benefits", "skate park benefit included", "skate park benefit package", "includes skate park benefit", "free skate park benefit", "skate park benefit-program", "skate-park benefit-program", "skate park benefit plan", "skate park benefit offered", "skate park benefits program", "skate park-benefit", "skate-park benefit", "skate-park-benefit", "skate park-benefit program", "skate park benefits package", "employee skate park benefits", "skate park benefits included", "skate-park benefits", "skate park benefits plan", "skate park benefits offered", "includes skate park benefits", "free skate park benefits", "a skate park benefit", "the skate park benefit", "(skate park benefit)", "skate park benefit?", "skate park benefit:", "skate park benefits program provided", "skate\u2013park benefit", "a skate park benefits", "the skate park benefits", "free skate park benefits program", "includes skate park benefit program", "free skate park benefit program", "skate park benefit available", "skate park benefits available", "employee skate park benefits program", "our skate park benefit", "with skate park benefit", "skate park\u2013benefit", "skate park benefit for employees", "skate park benefits for employees", "skate park benefit for all employees", "skate park benefits for all employees", "skate park benefit for staff", "skate park benefits for staff", "skate park benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["skate park benefits for all staff", "skate\u2014park benefit", "skate park\u2014benefit", "skate\u2014park benefits", "skate park\u2014benefits", "skate\u2013park benefits", "skate park\u2013benefits", "skate park-benefits", "skate-park-benefits", "skate park-benefits program", "skate-park benefits program", "skate-park benefit program", "skate-park benefit plan", "skate-park benefits plan", "skate park benefit programs", "skate park benefits programs", "skate park benefits-program", "skate\u2013park benefit program", "skate\u2014park benefit program", "a skate park benefit program", "the skate park benefit program", "a skate park benefits program", "skate\u2013park\u2013benefit", "skate\u2013park\u2013benefits", "skate\u2014park\u2014benefit", "skate park benefit for team", "skate park benefits for team", "skate park benefit for the team", "skate park benefits for the team", "including skate park benefit", "including skate park benefits", "includes a skate park benefit", "includes the skate park benefit", "including a skate park benefit", "including the skate park benefit", "your skate park benefit", "skate park benefit packages", "skate park benefit plans", "skate park benefits packages", "skate park benefits plans", "skate park benefit for everyone", "skate park benefits for everyone", "skate park benefit for members", "skate park benefit for workers", "skate\u2014park\u2014benefits", "skate park benefit for team members", "skate park benefits for team members", "skate park benefit for the team members", "skate park benefits for the team members", "skate park benefit for all team members", "skate park benefit for colleagues", "skate park benefits for colleagues", "skate park benefit for teammates", "skate park benefits for teammates", "skate park benefits for workers", "skate park benefit for all workers", "skate park benefit for personnel", "skate park benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("skate park benefit.").must).toEqual(onlySql);
  expect(post("skate  park benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
