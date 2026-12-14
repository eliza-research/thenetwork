import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flight credit benefit", "flight credit benefit program", "flight credit provided benefit", "flight credit allowance benefit", "flight credit stipend benefit", "flight credit coverage benefit", "flight credit perk benefit program", "flight credit access benefit program", "flight credit benefit provided", "employee flight credit benefit", "flight credit benefit program provided", "flight credit benefits", "flight credit benefit included", "flight credit benefit package", "includes flight credit benefit", "free flight credit benefit", "flight credit benefit-program", "flight-credit benefit-program", "flight credit benefit plan", "flight credit benefit offered", "flight credit benefits program", "flight credit-benefit", "flight-credit benefit", "flight-credit-benefit", "flight credit-benefit program", "flight credit benefits package", "employee flight credit benefits", "flight credit benefits included", "flight-credit benefits", "flight credit benefits plan", "flight credit benefits offered", "includes flight credit benefits", "free flight credit benefits", "a flight credit benefit", "the flight credit benefit", "(flight credit benefit)", "flight credit benefit?", "flight credit benefit:", "flight credit benefits program provided", "flight\u2013credit benefit", "a flight credit benefits", "the flight credit benefits", "free flight credit benefits program", "includes flight credit benefit program", "free flight credit benefit program", "flight credit benefit available", "flight credit benefits available", "employee flight credit benefits program", "our flight credit benefit", "with flight credit benefit", "flight credit\u2013benefit", "flight credit benefit for employees", "flight credit benefits for employees", "flight credit benefit for all employees", "flight credit benefits for all employees", "flight credit benefit for staff", "flight credit benefits for staff", "flight credit benefits for all workers", "flight credit benefit for all colleagues", "flight credit benefit for all teammates", "flight credit benefits for all teammates", "flight credit benefit for all personnel", "flight credit benefits for all personnel", "flight credit benefits for all members", "flight credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["flight credit benefit for all staff", "flight credit benefits for all staff", "flight\u2014credit benefit", "flight credit\u2014benefit", "flight\u2014credit benefits", "flight credit\u2014benefits", "flight\u2013credit benefits", "flight credit\u2013benefits", "flight credit-benefits", "flight-credit-benefits", "flight credit-benefits program", "flight-credit benefits program", "flight-credit benefit program", "flight-credit benefit plan", "flight-credit benefits plan", "flight credit benefit programs", "flight credit benefits programs", "flight credit benefits-program", "flight\u2013credit benefit program", "flight\u2014credit benefit program", "a flight credit benefit program", "the flight credit benefit program", "a flight credit benefits program", "flight\u2013credit\u2013benefit", "flight\u2013credit\u2013benefits", "flight\u2014credit\u2014benefit", "flight credit benefit for team", "flight credit benefits for team", "flight credit benefit for the team", "flight credit benefits for the team", "including flight credit benefit", "including flight credit benefits", "includes a flight credit benefit", "includes the flight credit benefit", "including a flight credit benefit", "including the flight credit benefit", "your flight credit benefit", "flight credit benefit packages", "flight credit benefit plans", "flight credit benefits packages", "flight credit benefits plans", "flight credit benefit for everyone", "flight credit benefits for everyone", "flight credit benefit for members", "flight credit benefit for workers", "flight\u2014credit\u2014benefits", "flight credit benefit for team members", "flight credit benefits for team members", "flight credit benefit for colleagues", "flight credit benefits for colleagues", "flight credit benefit for teammates", "flight credit benefits for teammates", "flight credit benefits for workers", "flight credit benefit for all workers", "flight credit benefit for personnel", "flight credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("flight credit benefit.").must).toEqual(onlySql);
  expect(post("flight  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
