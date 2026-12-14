import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vet discount benefit", "vet discount benefit program", "vet discount provided benefit", "vet discount allowance benefit", "vet discount stipend benefit", "vet discount coverage benefit", "vet discount perk benefit program", "vet discount access benefit program", "vet discount benefit provided", "employee vet discount benefit", "vet discount benefit program provided", "vet discount benefits", "vet discount benefit included", "vet discount benefit package", "includes vet discount benefit", "free vet discount benefit", "vet discount benefit-program", "vet-discount benefit-program", "vet discount benefit plan", "vet discount benefit offered", "vet discount benefits program", "vet discount-benefit", "vet-discount benefit", "vet-discount-benefit", "vet discount-benefit program", "vet discount benefits package", "employee vet discount benefits", "vet discount benefits included", "vet-discount benefits", "vet discount benefits plan", "vet discount benefits offered", "includes vet discount benefits", "free vet discount benefits", "a vet discount benefit", "the vet discount benefit", "(vet discount benefit)", "vet discount benefit?", "vet discount benefit:", "vet discount benefits program provided", "vet\u2013discount benefit", "a vet discount benefits", "the vet discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free vet discount benefits program", "includes vet discount benefit program", "free vet discount benefit program", "vet discount benefit available", "vet discount benefits available", "employee vet discount benefits program", "our vet discount benefit", "with vet discount benefit", "vet discount\u2013benefit", "vet discount benefit for employees", "vet discount benefits for employees", "vet discount benefit for all employees", "vet discount benefits for all employees", "vet discount benefit for staff", "vet discount benefits for staff", "vet discount benefit for all staff", "vet discount benefits for all staff", "vet\u2014discount benefit", "vet discount\u2014benefit", "vet\u2014discount benefits", "vet discount\u2014benefits", "vet\u2013discount benefits", "vet discount\u2013benefits", "vet discount-benefits", "vet-discount-benefits", "vet discount-benefits program", "vet-discount benefits program", "vet-discount benefit program", "vet-discount benefit plan", "vet-discount benefits plan", "vet discount benefit programs", "vet discount benefits programs", "vet discount benefits-program", "vet\u2013discount benefit program", "vet\u2014discount benefit program", "a vet discount benefit program", "the vet discount benefit program", "a vet discount benefits program", "vet\u2013discount\u2013benefit", "vet\u2013discount\u2013benefits", "vet\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vet discount benefit.").must).toEqual(onlySql);
  expect(post("vet  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
