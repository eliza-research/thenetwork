import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["support group benefit", "support group benefit program", "support group provided benefit", "support group allowance benefit", "support group stipend benefit", "support group coverage benefit", "support group perk benefit program", "support group access benefit program", "support group benefit provided", "employee support group benefit", "support group benefit program provided", "support group benefits", "support group benefit included", "support group benefit package", "includes support group benefit", "free support group benefit", "support group benefit-program", "support-group benefit-program", "support group benefit plan", "support group benefit offered", "support group benefits program", "support group-benefit", "support-group benefit", "support-group-benefit", "support group-benefit program", "support group benefits package", "employee support group benefits", "support group benefits included", "support-group benefits", "support group benefits plan", "support group benefits offered", "includes support group benefits", "free support group benefits", "a support group benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the support group benefit", "(support group benefit)", "support group benefit?", "support group benefit:", "support group benefits program provided", "support\u2013group benefit", "a support group benefits", "the support group benefits", "free support group benefits program", "includes support group benefit program", "free support group benefit program", "support group benefit available", "support group benefits available", "employee support group benefits program", "our support group benefit", "with support group benefit", "support group\u2013benefit", "support group benefit for employees", "support group benefits for employees", "support group benefit for all employees", "support group benefits for all employees", "support group benefit for staff", "support group benefits for staff", "support group benefit for all staff", "support group benefits for all staff", "support\u2014group benefit", "support group\u2014benefit", "support\u2014group benefits", "support group\u2014benefits", "support\u2013group benefits", "support group\u2013benefits", "support group-benefits", "support-group-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("support group benefit.").must).toEqual(onlySql);
  expect(post("support  group benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
