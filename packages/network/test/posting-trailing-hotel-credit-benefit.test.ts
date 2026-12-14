import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hotel credit benefit", "hotel credit benefit program", "hotel credit provided benefit", "hotel credit allowance benefit", "hotel credit stipend benefit", "hotel credit coverage benefit", "hotel credit perk benefit program", "hotel credit access benefit program", "hotel credit benefit provided", "employee hotel credit benefit", "hotel credit benefit program provided", "hotel credit benefits", "hotel credit benefit included", "hotel credit benefit package", "includes hotel credit benefit", "free hotel credit benefit", "hotel credit benefit-program", "hotel-credit benefit-program", "hotel credit benefit plan", "hotel credit benefit offered", "hotel credit benefits program", "hotel credit-benefit", "hotel-credit benefit", "hotel-credit-benefit", "hotel credit-benefit program", "hotel credit benefits package", "employee hotel credit benefits", "hotel credit benefits included", "hotel-credit benefits", "hotel credit benefits plan", "hotel credit benefits offered", "includes hotel credit benefits", "free hotel credit benefits", "a hotel credit benefit", "the hotel credit benefit", "(hotel credit benefit)", "hotel credit benefit?", "hotel credit benefit:", "hotel credit benefits program provided", "hotel\u2013credit benefit", "a hotel credit benefits", "the hotel credit benefits", "free hotel credit benefits program", "includes hotel credit benefit program", "free hotel credit benefit program", "hotel credit benefit available", "hotel credit benefits available", "employee hotel credit benefits program", "our hotel credit benefit", "with hotel credit benefit", "hotel credit\u2013benefit", "hotel credit benefit for employees", "hotel credit benefits for employees", "hotel credit benefit for all employees", "hotel credit benefits for all employees", "hotel credit benefit for staff", "hotel credit benefits for staff", "hotel credit benefits for all workers", "hotel credit benefit for all colleagues", "hotel credit benefits for all colleagues", "hotel credit benefit for all teammates", "hotel credit benefits for all teammates", "hotel credit benefit for all personnel", "hotel credit benefits for all personnel", "hotel credit benefits for all members", "hotel credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hotel credit benefit for all staff", "hotel credit benefits for all staff", "hotel\u2014credit benefit", "hotel credit\u2014benefit", "hotel\u2014credit benefits", "hotel credit\u2014benefits", "hotel\u2013credit benefits", "hotel credit\u2013benefits", "hotel credit-benefits", "hotel-credit-benefits", "hotel credit-benefits program", "hotel-credit benefits program", "hotel-credit benefit program", "hotel-credit benefit plan", "hotel-credit benefits plan", "hotel credit benefit programs", "hotel credit benefits programs", "hotel credit benefits-program", "hotel\u2013credit benefit program", "hotel\u2014credit benefit program", "a hotel credit benefit program", "the hotel credit benefit program", "a hotel credit benefits program", "hotel\u2013credit\u2013benefit", "hotel\u2013credit\u2013benefits", "hotel\u2014credit\u2014benefit", "hotel credit benefit for team", "hotel credit benefits for team", "hotel credit benefit for the team", "hotel credit benefits for the team", "including hotel credit benefit", "including hotel credit benefits", "includes a hotel credit benefit", "includes the hotel credit benefit", "including a hotel credit benefit", "including the hotel credit benefit", "your hotel credit benefit", "hotel credit benefit packages", "hotel credit benefit plans", "hotel credit benefits packages", "hotel credit benefits plans", "hotel credit benefit for everyone", "hotel credit benefits for everyone", "hotel credit benefit for members", "hotel credit benefit for workers", "hotel\u2014credit\u2014benefits", "hotel credit benefit for team members", "hotel credit benefits for team members", "hotel credit benefit for colleagues", "hotel credit benefits for colleagues", "hotel credit benefit for teammates", "hotel credit benefits for teammates", "hotel credit benefits for workers", "hotel credit benefit for all workers", "hotel credit benefit for personnel", "hotel credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hotel credit benefit.").must).toEqual(onlySql);
  expect(post("hotel  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
