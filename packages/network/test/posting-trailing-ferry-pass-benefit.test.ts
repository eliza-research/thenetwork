import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ferry pass benefit", "ferry pass benefit program", "ferry pass provided benefit", "ferry pass allowance benefit", "ferry pass stipend benefit", "ferry pass coverage benefit", "ferry pass perk benefit program", "ferry pass access benefit program", "ferry pass benefit provided", "employee ferry pass benefit", "ferry pass benefit program provided", "ferry pass benefits", "ferry pass benefit included", "ferry pass benefit package", "includes ferry pass benefit", "free ferry pass benefit", "ferry pass benefit-program", "ferry-pass benefit-program", "ferry pass benefit plan", "ferry pass benefit offered", "ferry pass benefits program", "ferry pass-benefit", "ferry-pass benefit", "ferry-pass-benefit", "ferry pass-benefit program", "ferry pass benefits package", "employee ferry pass benefits", "ferry pass benefits included", "ferry-pass benefits", "ferry pass benefits plan", "ferry pass benefits offered", "includes ferry pass benefits", "free ferry pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a ferry pass benefit", "the ferry pass benefit", "(ferry pass benefit)", "ferry pass benefit?", "ferry pass benefit:", "ferry pass benefits program provided", "ferry\u2013pass benefit", "a ferry pass benefits", "the ferry pass benefits", "free ferry pass benefits program", "includes ferry pass benefit program", "free ferry pass benefit program", "ferry pass benefit available", "ferry pass benefits available", "employee ferry pass benefits program", "our ferry pass benefit", "with ferry pass benefit", "ferry pass\u2013benefit", "ferry pass benefit for employees", "ferry pass benefits for employees", "ferry pass benefit for all employees", "ferry pass benefits for all employees", "ferry pass benefit for staff", "ferry pass benefits for staff", "ferry pass benefit for all staff", "ferry pass benefits for all staff", "ferry\u2014pass benefit", "ferry pass\u2014benefit", "ferry\u2014pass benefits", "ferry pass\u2014benefits", "ferry\u2013pass benefits", "ferry pass\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ferry pass benefit.").must).toEqual(onlySql);
  expect(post("ferry  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
