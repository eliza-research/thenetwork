import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["shuttle pass benefit", "shuttle pass benefit program", "shuttle pass provided benefit", "shuttle pass allowance benefit", "shuttle pass stipend benefit", "shuttle pass coverage benefit", "shuttle pass perk benefit program", "shuttle pass access benefit program", "shuttle pass benefit provided", "employee shuttle pass benefit", "shuttle pass benefit program provided", "shuttle pass benefits", "shuttle pass benefit included", "shuttle pass benefit package", "includes shuttle pass benefit", "free shuttle pass benefit", "shuttle pass benefit-program", "shuttle-pass benefit-program", "shuttle pass benefit plan", "shuttle pass benefit offered", "shuttle pass benefits program", "shuttle pass-benefit", "shuttle-pass benefit", "shuttle-pass-benefit", "shuttle pass-benefit program", "shuttle pass benefits package", "employee shuttle pass benefits", "shuttle pass benefits included", "shuttle-pass benefits", "shuttle pass benefits plan", "shuttle pass benefits offered", "includes shuttle pass benefits", "free shuttle pass benefits", "a shuttle pass benefit", "the shuttle pass benefit", "(shuttle pass benefit)", "shuttle pass benefit?", "shuttle pass benefit:", "shuttle pass benefits program provided", "shuttle\u2013pass benefit", "a shuttle pass benefits", "the shuttle pass benefits", "free shuttle pass benefits program", "includes shuttle pass benefit program", "free shuttle pass benefit program", "shuttle pass benefit available", "shuttle pass benefits available", "employee shuttle pass benefits program", "our shuttle pass benefit", "with shuttle pass benefit", "shuttle pass\u2013benefit", "shuttle pass benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["shuttle pass benefits for employees", "shuttle pass benefit for all employees", "shuttle pass benefits for all employees", "shuttle pass benefit for staff", "shuttle pass benefits for staff", "shuttle pass benefit for all staff", "shuttle pass benefits for all staff", "shuttle\u2014pass benefit", "shuttle pass\u2014benefit", "shuttle\u2014pass benefits", "shuttle pass\u2014benefits", "shuttle\u2013pass benefits", "shuttle pass\u2013benefits", "shuttle pass-benefits", "shuttle-pass-benefits", "shuttle pass-benefits program", "shuttle-pass benefits program", "shuttle-pass benefit program", "shuttle-pass benefit plan", "shuttle-pass benefits plan", "shuttle pass benefit programs", "shuttle pass benefits programs", "shuttle pass benefits-program", "shuttle\u2013pass benefit program", "shuttle\u2014pass benefit program", "a shuttle pass benefit program", "the shuttle pass benefit program", "a shuttle pass benefits program", "shuttle\u2013pass\u2013benefit", "shuttle\u2013pass\u2013benefits", "shuttle\u2014pass\u2014benefit", "shuttle pass benefit for team", "shuttle pass benefits for team", "shuttle pass benefit for the team", "shuttle pass benefits for the team", "including shuttle pass benefit", "including shuttle pass benefits", "includes a shuttle pass benefit", "includes the shuttle pass benefit", "including a shuttle pass benefit", "including the shuttle pass benefit", "your shuttle pass benefit", "shuttle pass benefit packages", "shuttle pass benefit plans", "shuttle pass benefits packages", "shuttle pass benefits plans", "shuttle pass benefit for everyone", "shuttle pass benefits for everyone", "shuttle pass benefit for members", "shuttle pass benefit for workers", "shuttle\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("shuttle pass benefit.").must).toEqual(onlySql);
  expect(post("shuttle  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
