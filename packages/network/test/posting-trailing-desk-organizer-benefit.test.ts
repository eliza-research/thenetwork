import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["desk organizer benefit", "desk organizer benefit program", "desk organizer provided benefit", "desk organizer allowance benefit", "desk organizer stipend benefit", "desk organizer coverage benefit", "desk organizer perk benefit program", "desk organizer access benefit program", "desk organizer benefit provided", "employee desk organizer benefit", "desk organizer benefit program provided", "desk organizer benefits", "desk organizer benefit included", "desk organizer benefit package", "includes desk organizer benefit", "free desk organizer benefit", "desk organizer benefit-program", "desk-organizer benefit-program", "desk organizer benefit plan", "desk organizer benefit offered", "desk organizer benefits program", "desk organizer-benefit", "desk-organizer benefit", "desk-organizer-benefit", "desk organizer-benefit program", "desk organizer benefits package", "employee desk organizer benefits", "desk organizer benefits included", "desk-organizer benefits", "desk organizer benefits plan", "desk organizer benefits offered", "includes desk organizer benefits", "free desk organizer benefits", "a desk organizer benefit", "desk-organizer benefit program", "desk-organizer benefit plan", "desk-organizer benefits plan", "desk organizer benefit programs", "desk organizer benefits programs", "desk organizer benefits-program", "desk\u2013organizer benefit program", "desk\u2014organizer benefit program", "a desk organizer benefit program", "the desk organizer benefit program", "a desk organizer benefits program", "desk\u2013organizer\u2013benefit", "desk\u2013organizer\u2013benefits", "desk\u2014organizer\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the desk organizer benefit", "(desk organizer benefit)", "desk organizer benefit?", "desk organizer benefit:", "desk organizer benefits program provided", "desk\u2013organizer benefit", "a desk organizer benefits", "the desk organizer benefits", "free desk organizer benefits program", "includes desk organizer benefit program", "free desk organizer benefit program", "desk organizer benefit available", "desk organizer benefits available", "employee desk organizer benefits program", "our desk organizer benefit", "with desk organizer benefit", "desk organizer\u2013benefit", "desk organizer benefit for employees", "desk organizer benefits for employees", "desk organizer benefit for all employees", "desk organizer benefit for staff", "desk organizer benefits for staff", "desk organizer benefit for all staff", "desk organizer benefits for all staff", "desk\u2014organizer benefit", "desk organizer\u2014benefit", "desk\u2014organizer benefits", "desk organizer\u2014benefits", "desk\u2013organizer benefits", "desk organizer\u2013benefits", "desk organizer-benefits", "desk-organizer-benefits", "desk organizer-benefits program", "desk-organizer benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("desk organizer benefit.").must).toEqual(onlySql);
  expect(post("desk  organizer benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
