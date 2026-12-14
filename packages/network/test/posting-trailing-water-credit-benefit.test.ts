import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["water credit benefit", "water credit benefit program", "water credit provided benefit", "water credit allowance benefit", "water credit stipend benefit", "water credit coverage benefit", "water credit perk benefit program", "water credit access benefit program", "water credit benefit provided", "employee water credit benefit", "water credit benefit program provided", "water credit benefits", "water credit benefit included", "water credit benefit package", "includes water credit benefit", "free water credit benefit", "water credit benefit-program", "water-credit benefit-program", "water credit benefit plan", "water credit benefit offered", "water credit benefits program", "water credit-benefit", "water-credit benefit", "water-credit-benefit", "water credit-benefit program", "water credit benefits package", "employee water credit benefits", "water credit benefits included", "water-credit benefits", "water credit benefits plan", "water credit benefits offered", "includes water credit benefits", "free water credit benefits", "a water credit benefit", "the water credit benefit", "(water credit benefit)", "water credit benefit?", "water credit benefit:", "water credit benefits program provided", "water\u2013credit benefit", "a water credit benefits", "the water credit benefits", "free water credit benefits program", "includes water credit benefit program", "free water credit benefit program", "water credit benefit available", "water credit benefits available", "employee water credit benefits program", "our water credit benefit", "with water credit benefit", "water credit\u2013benefit", "water credit benefit for employees", "water credit benefits for employees", "water credit benefit for all employees", "water credit benefits for all employees", "water credit benefit for staff", "water credit benefits for staff", "water credit benefit for all staff", "water credit benefits for all staff", "water\u2014credit benefit", "water credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["water\u2014credit benefits", "water credit\u2014benefits", "water\u2013credit benefits", "water credit\u2013benefits", "water credit-benefits", "water-credit-benefits", "water credit-benefits program", "water-credit benefits program", "water-credit benefit program", "water-credit benefit plan", "water-credit benefits plan", "water credit benefit programs", "water credit benefits programs", "water credit benefits-program", "water\u2013credit benefit program", "water\u2014credit benefit program", "a water credit benefit program", "the water credit benefit program", "a water credit benefits program", "water\u2013credit\u2013benefit", "water\u2013credit\u2013benefits", "water\u2014credit\u2014benefit", "water credit benefit for team", "water credit benefits for team", "water credit benefit for the team", "water credit benefits for the team", "including water credit benefit", "including water credit benefits", "includes a water credit benefit", "includes the water credit benefit", "including a water credit benefit", "including the water credit benefit", "your water credit benefit", "water credit benefit packages", "water credit benefit plans", "water credit benefits packages", "water credit benefits plans", "water credit benefit for everyone", "water credit benefits for everyone", "water credit benefit for members", "water credit benefit for workers", "water\u2014credit\u2014benefits", "water credit benefit for team members", "water credit benefits for team members", "water credit benefit for colleagues", "water credit benefits for colleagues", "water credit benefit for teammates", "water credit benefits for teammates", "water credit benefits for workers", "water credit benefit for all workers", "water credit benefit for personnel", "water credit benefits for personnel", "water credit benefits for all workers", "water credit benefit for all colleagues", "water credit benefits for all colleagues", "water credit benefit for all teammates", "water credit benefits for all teammates", "water credit benefit for all personnel", "water credit benefits for all personnel", "water credit benefits for all members", "water credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("water credit benefit.").must).toEqual(onlySql);
  expect(post("water  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
