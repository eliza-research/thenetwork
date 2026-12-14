import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["travel credit benefit", "travel credit benefit program", "travel credit provided benefit", "travel credit allowance benefit", "travel credit stipend benefit", "travel credit coverage benefit", "travel credit perk benefit program", "travel credit access benefit program", "travel credit benefit provided", "employee travel credit benefit", "travel credit benefit program provided", "travel credit benefits", "travel credit benefit included", "travel credit benefit package", "includes travel credit benefit", "free travel credit benefit", "travel credit benefit-program", "travel-credit benefit-program", "travel credit benefit plan", "travel credit benefit offered", "travel credit benefits program", "travel credit-benefit", "travel-credit benefit", "travel-credit-benefit", "travel credit-benefit program", "travel credit benefits package", "employee travel credit benefits", "travel credit benefits included", "travel-credit benefits", "travel credit benefits plan", "travel credit benefits offered", "includes travel credit benefits", "free travel credit benefits", "a travel credit benefit", "the travel credit benefit", "(travel credit benefit)", "travel credit benefit?", "travel credit benefit:", "travel credit benefits program provided", "travel\u2013credit benefit", "a travel credit benefits", "the travel credit benefits", "free travel credit benefits program", "includes travel credit benefit program", "free travel credit benefit program", "travel credit benefit available", "travel credit benefits available", "employee travel credit benefits program", "our travel credit benefit", "with travel credit benefit", "travel credit\u2013benefit", "travel credit benefit for employees", "travel credit benefit for team members", "travel credit benefits for team members", "travel credit benefit for colleagues", "travel credit benefits for colleagues", "travel credit benefit for teammates", "travel credit benefits for teammates", "travel credit benefits for workers", "travel credit benefit for all workers", "travel credit benefit for personnel", "travel credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["travel credit benefits for employees", "travel credit benefit for all employees", "travel credit benefits for all employees", "travel credit benefit for staff", "travel credit benefits for staff", "travel credit benefit for all staff", "travel credit benefits for all staff", "travel\u2014credit benefit", "travel credit\u2014benefit", "travel\u2014credit benefits", "travel credit\u2014benefits", "travel\u2013credit benefits", "travel credit\u2013benefits", "travel credit-benefits", "travel-credit-benefits", "travel credit-benefits program", "travel-credit benefits program", "travel-credit benefit program", "travel-credit benefit plan", "travel-credit benefits plan", "travel credit benefit programs", "travel credit benefits programs", "travel credit benefits-program", "travel\u2013credit benefit program", "travel\u2014credit benefit program", "a travel credit benefit program", "the travel credit benefit program", "a travel credit benefits program", "travel\u2013credit\u2013benefit", "travel\u2013credit\u2013benefits", "travel\u2014credit\u2014benefit", "travel credit benefit for team", "travel credit benefits for team", "travel credit benefit for the team", "travel credit benefits for the team", "including travel credit benefit", "including travel credit benefits", "includes a travel credit benefit", "includes the travel credit benefit", "including a travel credit benefit", "including the travel credit benefit", "your travel credit benefit", "travel credit benefit packages", "travel credit benefit plans", "travel credit benefits packages", "travel credit benefits plans", "travel credit benefit for everyone", "travel credit benefits for everyone", "travel credit benefit for members", "travel credit benefit for workers", "travel\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("travel credit benefit.").must).toEqual(onlySql);
  expect(post("travel  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
