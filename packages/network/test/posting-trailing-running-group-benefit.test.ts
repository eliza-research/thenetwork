import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["running group benefit", "running group benefit program", "running group provided benefit", "running group allowance benefit", "running group stipend benefit", "running group coverage benefit", "running group perk benefit program", "running group access benefit program", "running group benefit provided", "employee running group benefit", "running group benefit program provided", "running group benefits", "running group benefit included", "running group benefit package", "includes running group benefit", "free running group benefit", "running group benefit-program", "running-group benefit-program", "running group benefit plan", "running group benefit offered", "running group benefits program", "running group-benefit", "running-group benefit", "running-group-benefit", "running group-benefit program", "running group benefits package", "employee running group benefits", "running group benefits included", "running-group benefits", "running group benefits plan", "running group benefits offered", "includes running group benefits", "free running group benefits", "a running group benefit", "the running group benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(running group benefit)", "running group benefit?", "running group benefit:", "running group benefits program provided", "running\u2013group benefit", "a running group benefits", "the running group benefits", "free running group benefits program", "includes running group benefit program", "free running group benefit program", "running group benefit available", "running group benefits available", "employee running group benefits program", "our running group benefit", "with running group benefit", "running group\u2013benefit", "running group benefit for employees", "running group benefits for employees", "running group benefit for all employees", "running group benefits for all employees", "running group benefit for staff", "running group benefits for staff", "running group benefit for all staff", "running group benefits for all staff", "running\u2014group benefit", "running group\u2014benefit", "running\u2014group benefits", "running group\u2014benefits", "running\u2013group benefits", "running group\u2013benefits", "running group-benefits", "running-group-benefits", "running group-benefits program", "running-group benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("running group benefit.").must).toEqual(onlySql);
  expect(post("running  group benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
