import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fuel credit benefit", "fuel credit benefit program", "fuel credit provided benefit", "fuel credit allowance benefit", "fuel credit stipend benefit", "fuel credit coverage benefit", "fuel credit perk benefit program", "fuel credit access benefit program", "fuel credit benefit provided", "employee fuel credit benefit", "fuel credit benefit program provided", "fuel credit benefits", "fuel credit benefit included", "fuel credit benefit package", "includes fuel credit benefit", "free fuel credit benefit", "fuel credit benefit-program", "fuel-credit benefit-program", "fuel credit benefit plan", "fuel credit benefit offered", "fuel credit benefits program", "fuel credit-benefit", "fuel-credit benefit", "fuel-credit-benefit", "fuel credit-benefit program", "fuel credit benefits package", "employee fuel credit benefits", "fuel credit benefits included", "fuel-credit benefits", "fuel credit benefits plan", "fuel credit benefits offered", "includes fuel credit benefits", "free fuel credit benefits", "a fuel credit benefit", "the fuel credit benefit", "(fuel credit benefit)", "fuel credit benefit?", "fuel credit benefit:", "fuel credit benefits program provided", "fuel\u2013credit benefit", "a fuel credit benefits", "the fuel credit benefits", "free fuel credit benefits program", "includes fuel credit benefit program", "free fuel credit benefit program", "fuel credit benefit available", "fuel credit benefits available", "employee fuel credit benefits program", "our fuel credit benefit", "with fuel credit benefit", "fuel credit\u2013benefit", "fuel credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fuel credit benefits for employees", "fuel credit benefit for all employees", "fuel credit benefits for all employees", "fuel credit benefit for staff", "fuel credit benefits for staff", "fuel credit benefit for all staff", "fuel credit benefits for all staff", "fuel\u2014credit benefit", "fuel credit\u2014benefit", "fuel\u2014credit benefits", "fuel credit\u2014benefits", "fuel\u2013credit benefits", "fuel credit\u2013benefits", "fuel credit-benefits", "fuel-credit-benefits", "fuel credit-benefits program", "fuel-credit benefits program", "fuel-credit benefit program", "fuel-credit benefit plan", "fuel-credit benefits plan", "fuel credit benefit programs", "fuel credit benefits programs", "fuel credit benefits-program", "fuel\u2013credit benefit program", "fuel\u2014credit benefit program", "a fuel credit benefit program", "the fuel credit benefit program", "a fuel credit benefits program", "fuel\u2013credit\u2013benefit", "fuel\u2013credit\u2013benefits", "fuel\u2014credit\u2014benefit", "fuel credit benefit for team", "fuel credit benefits for team", "fuel credit benefit for the team", "fuel credit benefits for the team", "including fuel credit benefit", "including fuel credit benefits", "includes a fuel credit benefit", "includes the fuel credit benefit", "including a fuel credit benefit", "including the fuel credit benefit", "your fuel credit benefit", "fuel credit benefit packages", "fuel credit benefit plans", "fuel credit benefits packages", "fuel credit benefits plans", "fuel credit benefit for everyone", "fuel credit benefits for everyone", "fuel credit benefit for members", "fuel credit benefit for workers", "fuel\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fuel credit benefit.").must).toEqual(onlySql);
  expect(post("fuel  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
