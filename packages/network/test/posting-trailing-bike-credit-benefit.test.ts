import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bike credit benefit", "bike credit benefit program", "bike credit provided benefit", "bike credit allowance benefit", "bike credit stipend benefit", "bike credit coverage benefit", "bike credit perk benefit program", "bike credit access benefit program", "bike credit benefit provided", "employee bike credit benefit", "bike credit benefit program provided", "bike credit benefits", "bike credit benefit included", "bike credit benefit package", "includes bike credit benefit", "free bike credit benefit", "bike credit benefit-program", "bike-credit benefit-program", "bike credit benefit plan", "bike credit benefit offered", "bike credit benefits program", "bike credit-benefit", "bike-credit benefit", "bike-credit-benefit", "bike credit-benefit program", "bike credit benefits package", "employee bike credit benefits", "bike credit benefits included", "bike-credit benefits", "bike credit benefits plan", "bike credit benefits offered", "includes bike credit benefits", "free bike credit benefits", "a bike credit benefit", "the bike credit benefit", "(bike credit benefit)", "bike credit benefit?", "bike credit benefit:", "bike credit benefits program provided", "bike\u2013credit benefit", "a bike credit benefits", "the bike credit benefits", "free bike credit benefits program", "includes bike credit benefit program", "free bike credit benefit program", "bike credit benefit available", "bike credit benefits available", "employee bike credit benefits program", "our bike credit benefit", "with bike credit benefit", "bike credit\u2013benefit", "bike credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["bike credit benefits for employees", "bike credit benefit for all employees", "bike credit benefits for all employees", "bike credit benefit for staff", "bike credit benefits for staff", "bike credit benefit for all staff", "bike credit benefits for all staff", "bike\u2014credit benefit", "bike credit\u2014benefit", "bike\u2014credit benefits", "bike credit\u2014benefits", "bike\u2013credit benefits", "bike credit\u2013benefits", "bike credit-benefits", "bike-credit-benefits", "bike credit-benefits program", "bike-credit benefits program", "bike-credit benefit program", "bike-credit benefit plan", "bike-credit benefits plan", "bike credit benefit programs", "bike credit benefits programs", "bike credit benefits-program", "bike\u2013credit benefit program", "bike\u2014credit benefit program", "a bike credit benefit program", "the bike credit benefit program", "a bike credit benefits program", "bike\u2013credit\u2013benefit", "bike\u2013credit\u2013benefits", "bike\u2014credit\u2014benefit", "bike credit benefit for team", "bike credit benefits for team", "bike credit benefit for the team", "bike credit benefits for the team", "including bike credit benefit", "including bike credit benefits", "includes a bike credit benefit", "includes the bike credit benefit", "including a bike credit benefit", "including the bike credit benefit", "your bike credit benefit", "bike credit benefit packages", "bike credit benefit plans", "bike credit benefits packages", "bike credit benefits plans", "bike credit benefit for everyone", "bike credit benefits for everyone", "bike credit benefit for members", "bike credit benefit for workers", "bike\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bike credit benefit.").must).toEqual(onlySql);
  expect(post("bike  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
