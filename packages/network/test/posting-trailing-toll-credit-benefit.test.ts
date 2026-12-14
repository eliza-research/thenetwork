import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["toll credit benefit", "toll credit benefit program", "toll credit provided benefit", "toll credit allowance benefit", "toll credit stipend benefit", "toll credit coverage benefit", "toll credit perk benefit program", "toll credit access benefit program", "toll credit benefit provided", "employee toll credit benefit", "toll credit benefit program provided", "toll credit benefits", "toll credit benefit included", "toll credit benefit package", "includes toll credit benefit", "free toll credit benefit", "toll credit benefit-program", "toll-credit benefit-program", "toll credit benefit plan", "toll credit benefit offered", "toll credit benefits program", "toll credit-benefit", "toll-credit benefit", "toll-credit-benefit", "toll credit-benefit program", "toll credit benefits package", "employee toll credit benefits", "toll credit benefits included", "toll-credit benefits", "toll credit benefits plan", "toll credit benefits offered", "includes toll credit benefits", "free toll credit benefits", "a toll credit benefit", "the toll credit benefit", "(toll credit benefit)", "toll credit benefit?", "toll credit benefit:", "toll credit benefits program provided", "toll\u2013credit benefit", "a toll credit benefits", "the toll credit benefits", "free toll credit benefits program", "includes toll credit benefit program", "free toll credit benefit program", "toll credit benefit available", "toll credit benefits available", "employee toll credit benefits program", "our toll credit benefit", "with toll credit benefit", "toll credit\u2013benefit", "toll credit benefit for employees", "toll credit benefits for employees", "toll credit benefit for all employees", "toll credit benefits for all employees", "toll credit benefit for staff", "toll credit benefits for staff", "toll credit benefit for all staff", "toll credit benefits for all staff", "toll\u2014credit benefit", "toll credit\u2014benefit", "toll\u2014credit benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["toll credit\u2014benefits", "toll\u2013credit benefits", "toll credit\u2013benefits", "toll credit-benefits", "toll-credit-benefits", "toll credit-benefits program", "toll-credit benefits program", "toll-credit benefit program", "toll-credit benefit plan", "toll-credit benefits plan", "toll credit benefit programs", "toll credit benefits programs", "toll credit benefits-program", "toll\u2013credit benefit program", "toll\u2014credit benefit program", "a toll credit benefit program", "the toll credit benefit program", "a toll credit benefits program", "toll\u2013credit\u2013benefit", "toll\u2013credit\u2013benefits", "toll\u2014credit\u2014benefit", "toll credit benefit for team", "toll credit benefits for team", "toll credit benefit for the team", "toll credit benefits for the team", "including toll credit benefit", "including toll credit benefits", "includes a toll credit benefit", "includes the toll credit benefit", "including a toll credit benefit", "including the toll credit benefit", "your toll credit benefit", "toll credit benefit packages", "toll credit benefit plans", "toll credit benefits packages", "toll credit benefits plans", "toll credit benefit for everyone", "toll credit benefits for everyone", "toll credit benefit for members", "toll credit benefit for workers", "toll\u2014credit\u2014benefits", "toll credit benefit for team members", "toll credit benefits for team members", "toll credit benefit for the team members", "toll credit benefit for all team members", "toll credit benefit for colleagues", "toll credit benefits for colleagues", "toll credit benefit for teammates", "toll credit benefits for teammates", "toll credit benefits for workers", "toll credit benefit for all workers", "toll credit benefit for personnel", "toll credit benefits for personnel", "toll credit benefits for all workers", "toll credit benefit for all colleagues", "toll credit benefits for all colleagues", "toll credit benefit for all teammates", "toll credit benefits for all teammates", "toll credit benefit for all personnel", "toll credit benefits for all personnel", "toll credit benefits for all members", "toll credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("toll credit benefit.").must).toEqual(onlySql);
  expect(post("toll  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
