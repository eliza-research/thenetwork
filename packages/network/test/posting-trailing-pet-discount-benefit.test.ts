import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pet discount benefit", "pet discount benefit program", "pet discount provided benefit", "pet discount allowance benefit", "pet discount stipend benefit", "pet discount coverage benefit", "pet discount perk benefit program", "pet discount access benefit program", "pet discount benefit provided", "employee pet discount benefit", "pet discount benefit program provided", "pet discount benefits", "pet discount benefit included", "pet discount benefit package", "includes pet discount benefit", "free pet discount benefit", "pet discount benefit-program", "pet-discount benefit-program", "pet discount benefit plan", "pet discount benefit offered", "pet discount benefits program", "pet discount-benefit", "pet-discount benefit", "pet-discount-benefit", "pet discount-benefit program", "pet discount benefits package", "employee pet discount benefits", "pet discount benefits included", "pet-discount benefits", "pet discount benefits plan", "pet discount benefits offered", "includes pet discount benefits", "free pet discount benefits", "a pet discount benefit", "the pet discount benefit", "(pet discount benefit)", "pet discount benefit?", "pet discount benefit:", "pet discount benefits program provided", "pet\u2013discount benefit", "a pet discount benefits", "the pet discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free pet discount benefits program", "includes pet discount benefit program", "free pet discount benefit program", "pet discount benefit available", "pet discount benefits available", "employee pet discount benefits program", "our pet discount benefit", "with pet discount benefit", "pet discount\u2013benefit", "pet discount benefit for employees", "pet discount benefits for employees", "pet discount benefit for all employees", "pet discount benefits for all employees", "pet discount benefit for staff", "pet discount benefits for staff", "pet discount benefit for all staff", "pet discount benefits for all staff", "pet\u2014discount benefit", "pet discount\u2014benefit", "pet\u2014discount benefits", "pet discount\u2014benefits", "pet\u2013discount benefits", "pet discount\u2013benefits", "pet discount-benefits", "pet-discount-benefits", "pet discount-benefits program", "pet-discount benefits program", "pet-discount benefit program", "pet-discount benefit plan", "pet-discount benefits plan", "pet discount benefit programs", "pet discount benefits programs", "pet discount benefits-program", "pet\u2013discount benefit program", "pet\u2014discount benefit program", "a pet discount benefit program", "the pet discount benefit program", "a pet discount benefits program", "pet\u2013discount\u2013benefit", "pet\u2013discount\u2013benefits", "pet\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pet discount benefit.").must).toEqual(onlySql);
  expect(post("pet  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
