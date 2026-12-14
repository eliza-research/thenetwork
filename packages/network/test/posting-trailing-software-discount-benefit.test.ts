import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["software discount benefit", "software discount benefit program", "software discount provided benefit", "software discount allowance benefit", "software discount stipend benefit", "software discount coverage benefit", "software discount perk benefit program", "software discount access benefit program", "software discount benefit provided", "employee software discount benefit", "software discount benefits", "software discount benefit included", "software discount benefit package", "includes software discount benefit", "free software discount benefit", "software discount benefit-program", "software-discount benefit-program", "software discount benefit plan", "software discount benefit offered", "software discount benefits program", "software discount-benefit", "software-discount benefit", "software-discount-benefit", "software discount-benefit program", "software discount benefits package", "employee software discount benefits", "software discount benefits included", "software-discount benefits", "software discount benefits plan", "software discount benefits offered", "includes software discount benefits", "free software discount benefits", "a software discount benefit", "the software discount benefit", "(software discount benefit)", "software discount benefit?", "software discount benefit:", "software\u2013discount benefit", "a software discount benefits", "the software discount benefits", "software discount benefit for team", "software discount benefits for team", "software discount benefit for the team", "software discount benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free software discount benefits program", "free software discount benefit program", "software discount benefit available", "software discount benefits available", "our software discount benefit", "with software discount benefit", "software discount\u2013benefit", "software discount benefit for employees", "software discount benefits for employees", "software discount benefit for staff", "software discount benefits for staff", "software discount benefit for all staff", "software discount benefits for all staff", "software\u2014discount benefit", "software discount\u2014benefit", "software\u2014discount benefits", "software discount\u2014benefits", "software\u2013discount benefits", "software discount\u2013benefits", "software discount-benefits", "software-discount-benefits", "software discount-benefits program", "software-discount benefits program", "software discount benefit for all employees", "software discount benefits for all employees", "software-discount benefit program", "software-discount benefit plan", "software-discount benefits plan", "software discount benefit programs", "software discount benefits programs", "software discount benefits-program", "software\u2013discount benefit program", "software\u2014discount benefit program", "a software discount benefit program", "the software discount benefit program", "a software discount benefits program", "software\u2013discount\u2013benefit", "software\u2013discount\u2013benefits", "software\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("software discount benefit.").must).toEqual(onlySql);
  expect(post("software  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
