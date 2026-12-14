import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["visitor parking benefit", "visitor parking benefit program", "visitor parking provided benefit", "visitor parking allowance benefit", "visitor parking stipend benefit", "visitor parking coverage benefit", "visitor parking perk benefit program", "visitor parking access benefit program", "visitor parking benefit provided", "employee visitor parking benefit", "visitor parking benefit program provided", "visitor parking benefits", "visitor parking benefit included", "visitor parking benefit package", "includes visitor parking benefit", "free visitor parking benefit", "visitor parking benefit-program", "visitor-parking benefit-program", "visitor parking benefit plan", "visitor parking benefit offered", "visitor parking benefits program", "visitor parking-benefit", "visitor-parking benefit", "visitor-parking-benefit", "visitor parking-benefit program", "visitor parking benefits package", "employee visitor parking benefits", "visitor parking benefits included", "visitor-parking benefits", "visitor parking benefits plan", "visitor parking benefits offered", "includes visitor parking benefits", "free visitor parking benefits", "a visitor parking benefit", "the visitor parking benefit", "(visitor parking benefit)", "visitor parking benefit?", "visitor parking benefit:", "visitor\u2013parking benefit", "a visitor parking benefits", "the visitor parking benefits", "free visitor parking benefits program", "includes visitor parking benefit program", "visitor parking benefit for team members", "visitor parking benefit for colleagues", "visitor parking benefits for colleagues", "visitor parking benefit for teammates", "visitor parking benefits for teammates", "visitor parking benefit for workers", "visitor parking benefits for workers", "visitor parking benefit for all workers", "visitor parking benefit for personnel", "visitor parking benefits for personnel", "including visitor parking benefit", "including visitor parking benefits", "includes a visitor parking benefit", "includes the visitor parking benefit", "visitor parking benefit packages", "visitor parking benefits packages", "visitor parking benefit for everyone", "visitor parking benefit for members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free visitor parking benefit program", "visitor parking benefit available", "visitor parking benefits available", "our visitor parking benefit", "with visitor parking benefit", "visitor parking\u2013benefit", "visitor parking benefit for employees", "visitor parking benefits for employees", "visitor parking benefit for staff", "visitor parking benefits for staff", "visitor parking benefit for all staff", "visitor parking benefits for all staff", "visitor\u2014parking benefit", "visitor parking\u2014benefit", "visitor\u2014parking benefits", "visitor parking\u2014benefits", "visitor\u2013parking benefits", "visitor parking\u2013benefits", "visitor parking-benefits", "visitor-parking-benefits", "visitor parking-benefits program", "visitor-parking benefits program", "visitor parking benefit for all employees", "visitor parking benefits for all employees", "visitor-parking benefit program", "visitor-parking benefit plan", "visitor-parking benefits plan", "visitor parking benefit programs", "visitor parking benefits programs", "visitor parking benefits-program", "visitor\u2013parking benefit program", "visitor\u2014parking benefit program", "a visitor parking benefit program", "the visitor parking benefit program", "a visitor parking benefits program", "visitor\u2013parking\u2013benefit", "visitor\u2013parking\u2013benefits", "visitor\u2014parking\u2014benefit", "visitor parking benefit for team", "visitor parking benefits for team", "visitor parking benefit for the team", "visitor parking benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("visitor parking benefit.").must).toEqual(onlySql);
  expect(post("visitor  parking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
