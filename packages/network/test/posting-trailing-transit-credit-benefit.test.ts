import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["transit credit benefit", "transit credit benefit program", "transit credit provided benefit", "transit credit allowance benefit", "transit credit stipend benefit", "transit credit coverage benefit", "transit credit perk benefit program", "transit credit access benefit program", "transit credit benefit provided", "employee transit credit benefit", "transit credit benefit program provided", "transit credit benefits", "transit credit benefit included", "transit credit benefit package", "includes transit credit benefit", "free transit credit benefit", "transit credit benefit-program", "transit-credit benefit-program", "transit credit benefit plan", "transit credit benefit offered", "transit credit benefits program", "transit credit-benefit", "transit-credit benefit", "transit-credit-benefit", "transit credit-benefit program", "transit credit benefits package", "employee transit credit benefits", "transit credit benefits included", "transit-credit benefits", "transit credit benefits plan", "transit credit benefits offered", "includes transit credit benefits", "free transit credit benefits", "a transit credit benefit", "the transit credit benefit", "(transit credit benefit)", "transit credit benefit?", "transit credit benefit:", "transit credit benefits program provided", "transit\u2013credit benefit", "a transit credit benefits", "the transit credit benefits", "free transit credit benefits program", "includes transit credit benefit program", "free transit credit benefit program", "transit credit benefit available", "transit credit benefits available", "employee transit credit benefits program", "our transit credit benefit", "with transit credit benefit", "transit credit\u2013benefit", "transit credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["transit credit benefits for employees", "transit credit benefit for all employees", "transit credit benefit for staff", "transit credit benefits for staff", "transit credit benefit for all staff", "transit credit benefits for all staff", "transit\u2014credit benefit", "transit credit\u2014benefit", "transit\u2014credit benefits", "transit credit\u2014benefits", "transit\u2013credit benefits", "transit credit\u2013benefits", "transit credit-benefits", "transit-credit-benefits", "transit credit-benefits program", "transit-credit benefits program", "transit credit benefits for all employees", "transit-credit benefit program", "transit-credit benefit plan", "transit-credit benefits plan", "transit credit benefit programs", "transit credit benefits programs", "transit credit benefits-program", "transit\u2013credit benefit program", "transit\u2014credit benefit program", "a transit credit benefit program", "the transit credit benefit program", "a transit credit benefits program", "transit\u2013credit\u2013benefit", "transit\u2013credit\u2013benefits", "transit\u2014credit\u2014benefit", "transit credit benefit for team", "transit credit benefits for team", "transit credit benefit for the team", "transit credit benefits for the team", "including transit credit benefit", "including transit credit benefits", "includes a transit credit benefit", "includes the transit credit benefit", "including a transit credit benefit", "including the transit credit benefit", "your transit credit benefit", "transit credit benefit packages", "transit credit benefit plans", "transit credit benefits packages", "transit credit benefits plans", "transit credit benefit for everyone", "transit credit benefits for everyone", "transit credit benefit for members", "transit credit benefit for workers", "transit\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("transit credit benefit.").must).toEqual(onlySql);
  expect(post("transit  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
