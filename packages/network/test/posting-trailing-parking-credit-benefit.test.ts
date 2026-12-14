import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking credit benefit", "parking credit benefit program", "parking credit provided benefit", "parking credit allowance benefit", "parking credit stipend benefit", "parking credit coverage benefit", "parking credit perk benefit program", "parking credit access benefit program", "parking credit benefit provided", "employee parking credit benefit", "parking credit benefit program provided", "parking credit benefits", "parking credit benefit included", "parking credit benefit package", "includes parking credit benefit", "free parking credit benefit", "parking credit benefit-program", "parking-credit benefit-program", "parking credit benefit plan", "parking credit benefit offered", "parking credit benefits program", "parking credit-benefit", "parking-credit benefit", "parking-credit-benefit", "parking credit-benefit program", "parking credit benefits package", "employee parking credit benefits", "parking credit benefits included", "parking-credit benefits", "parking credit benefits plan", "parking credit benefits offered", "includes parking credit benefits", "free parking credit benefits", "a parking credit benefit", "the parking credit benefit", "(parking credit benefit)", "parking credit benefit?", "parking credit benefit:", "parking credit benefits program provided", "parking\u2013credit benefit", "a parking credit benefits", "the parking credit benefits", "free parking credit benefits program", "includes parking credit benefit program", "free parking credit benefit program", "parking credit benefit available", "parking credit benefits available", "employee parking credit benefits program", "our parking credit benefit", "with parking credit benefit", "parking credit\u2013benefit", "parking credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["parking credit benefits for employees", "parking credit benefit for all employees", "parking credit benefit for staff", "parking credit benefits for staff", "parking credit benefit for all staff", "parking credit benefits for all staff", "parking\u2014credit benefit", "parking credit\u2014benefit", "parking\u2014credit benefits", "parking credit\u2014benefits", "parking\u2013credit benefits", "parking credit\u2013benefits", "parking credit-benefits", "parking-credit-benefits", "parking credit-benefits program", "parking-credit benefits program", "parking credit benefits for all employees", "parking-credit benefit program", "parking-credit benefit plan", "parking-credit benefits plan", "parking credit benefit programs", "parking credit benefits programs", "parking credit benefits-program", "parking\u2013credit benefit program", "parking\u2014credit benefit program", "a parking credit benefit program", "the parking credit benefit program", "a parking credit benefits program", "parking\u2013credit\u2013benefit", "parking\u2013credit\u2013benefits", "parking\u2014credit\u2014benefit", "parking credit benefit for team", "parking credit benefits for team", "parking credit benefit for the team", "parking credit benefits for the team", "including parking credit benefit", "including parking credit benefits", "includes a parking credit benefit", "includes the parking credit benefit", "including a parking credit benefit", "including the parking credit benefit", "your parking credit benefit", "parking credit benefit packages", "parking credit benefit plans", "parking credit benefits packages", "parking credit benefits plans", "parking credit benefit for everyone", "parking credit benefits for everyone", "parking credit benefit for members", "parking credit benefit for workers", "parking\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking credit benefit.").must).toEqual(onlySql);
  expect(post("parking  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
