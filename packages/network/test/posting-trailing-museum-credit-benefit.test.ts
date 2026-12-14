import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["museum credit benefit", "museum credit benefit program", "museum credit provided benefit", "museum credit allowance benefit", "museum credit stipend benefit", "museum credit coverage benefit", "museum credit perk benefit program", "museum credit access benefit program", "museum credit benefit provided", "employee museum credit benefit", "museum credit benefit program provided", "museum credit benefits", "museum credit benefit included", "museum credit benefit package", "includes museum credit benefit", "free museum credit benefit", "museum credit benefit-program", "museum-credit benefit-program", "museum credit benefit plan", "museum credit benefit offered", "museum credit benefits program", "museum credit-benefit", "museum-credit benefit", "museum-credit-benefit", "museum credit-benefit program", "museum credit benefits package", "employee museum credit benefits", "museum credit benefits included", "museum-credit benefits", "museum credit benefits plan", "museum credit benefits offered", "includes museum credit benefits", "free museum credit benefits", "a museum credit benefit", "the museum credit benefit", "(museum credit benefit)", "museum credit benefit?", "museum credit benefit:", "museum credit benefits program provided", "museum\u2013credit benefit", "a museum credit benefits", "the museum credit benefits", "free museum credit benefits program", "includes museum credit benefit program", "free museum credit benefit program", "museum credit benefit available", "museum credit benefits available", "employee museum credit benefits program", "our museum credit benefit", "with museum credit benefit", "museum credit\u2013benefit", "museum credit benefit for employees", "museum credit benefits for employees", "museum credit benefit for all employees", "museum credit benefits for all employees", "museum credit benefit for staff", "museum credit benefits for staff", "museum credit benefits for all workers", "museum credit benefit for all colleagues", "museum credit benefit for all teammates", "museum credit benefits for all teammates", "museum credit benefit for all personnel", "museum credit benefits for all personnel", "museum credit benefits for all members", "museum credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["museum credit benefit for all staff", "museum credit benefits for all staff", "museum\u2014credit benefit", "museum credit\u2014benefit", "museum\u2014credit benefits", "museum credit\u2014benefits", "museum\u2013credit benefits", "museum credit\u2013benefits", "museum credit-benefits", "museum-credit-benefits", "museum credit-benefits program", "museum-credit benefits program", "museum-credit benefit program", "museum-credit benefit plan", "museum-credit benefits plan", "museum credit benefit programs", "museum credit benefits programs", "museum credit benefits-program", "museum\u2013credit benefit program", "museum\u2014credit benefit program", "a museum credit benefit program", "the museum credit benefit program", "a museum credit benefits program", "museum\u2013credit\u2013benefit", "museum\u2013credit\u2013benefits", "museum\u2014credit\u2014benefit", "museum credit benefit for team", "museum credit benefits for team", "museum credit benefit for the team", "museum credit benefits for the team", "including museum credit benefit", "including museum credit benefits", "includes a museum credit benefit", "includes the museum credit benefit", "including a museum credit benefit", "including the museum credit benefit", "your museum credit benefit", "museum credit benefit packages", "museum credit benefit plans", "museum credit benefits packages", "museum credit benefits plans", "museum credit benefit for everyone", "museum credit benefits for everyone", "museum credit benefit for members", "museum credit benefit for workers", "museum\u2014credit\u2014benefits", "museum credit benefit for team members", "museum credit benefits for team members", "museum credit benefit for colleagues", "museum credit benefits for colleagues", "museum credit benefit for teammates", "museum credit benefits for teammates", "museum credit benefits for workers", "museum credit benefit for all workers", "museum credit benefit for personnel", "museum credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("museum credit benefit.").must).toEqual(onlySql);
  expect(post("museum  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
