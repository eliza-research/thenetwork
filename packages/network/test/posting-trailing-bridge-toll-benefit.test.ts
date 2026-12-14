import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bridge toll benefit", "bridge toll benefit program", "bridge toll provided benefit", "bridge toll allowance benefit", "bridge toll stipend benefit", "bridge toll coverage benefit", "bridge toll perk benefit program", "bridge toll access benefit program", "bridge toll benefit provided", "employee bridge toll benefit", "bridge toll benefit program provided", "bridge toll benefits", "bridge toll benefit included", "bridge toll benefit package", "includes bridge toll benefit", "free bridge toll benefit", "bridge toll benefit-program", "bridge-toll benefit-program", "bridge toll benefit plan", "bridge toll benefit offered", "bridge toll benefits program", "bridge toll-benefit", "bridge-toll benefit", "bridge-toll-benefit", "bridge toll-benefit program", "bridge toll benefits package", "employee bridge toll benefits", "bridge toll benefits included", "bridge-toll benefits", "bridge toll benefits plan", "bridge toll benefits offered", "includes bridge toll benefits", "free bridge toll benefits", "a bridge toll benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the bridge toll benefit", "(bridge toll benefit)", "bridge toll benefit?", "bridge toll benefit:", "bridge toll benefits program provided", "bridge\u2013toll benefit", "a bridge toll benefits", "the bridge toll benefits", "free bridge toll benefits program", "includes bridge toll benefit program", "free bridge toll benefit program", "bridge toll benefit available", "bridge toll benefits available", "employee bridge toll benefits program", "our bridge toll benefit", "with bridge toll benefit", "bridge toll\u2013benefit", "bridge toll benefit for employees", "bridge toll benefits for employees", "bridge toll benefit for all employees", "bridge toll benefits for all employees", "bridge toll benefit for staff", "bridge toll benefits for staff", "bridge toll benefit for all staff", "bridge toll benefits for all staff", "bridge\u2014toll benefit", "bridge toll\u2014benefit", "bridge\u2014toll benefits", "bridge toll\u2014benefits", "bridge\u2013toll benefits", "bridge toll\u2013benefits", "bridge toll-benefits", "bridge-toll-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bridge toll benefit.").must).toEqual(onlySql);
  expect(post("bridge  toll benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
