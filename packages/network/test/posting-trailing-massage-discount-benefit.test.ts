import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["massage discount benefit", "massage discount benefit program", "massage discount provided benefit", "massage discount allowance benefit", "massage discount stipend benefit", "massage discount coverage benefit", "massage discount perk benefit program", "massage discount access benefit program", "massage discount benefit provided", "employee massage discount benefit", "massage discount benefits", "massage discount benefit included", "massage discount benefit package", "includes massage discount benefit", "free massage discount benefit", "massage discount benefit-program", "massage-discount benefit-program", "massage discount benefit plan", "massage discount benefit offered", "massage discount benefits program", "massage discount-benefit", "massage-discount benefit", "massage-discount-benefit", "massage discount-benefit program", "massage discount benefits package", "employee massage discount benefits", "massage discount benefits included", "massage-discount benefits", "massage discount benefits plan", "massage discount benefits offered", "includes massage discount benefits", "free massage discount benefits", "a massage discount benefit", "the massage discount benefit", "(massage discount benefit)", "massage discount benefit?", "massage discount benefit:", "massage\u2013discount benefit", "a massage discount benefits", "the massage discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free massage discount benefits program", "free massage discount benefit program", "massage discount benefit available", "massage discount benefits available", "our massage discount benefit", "with massage discount benefit", "massage discount\u2013benefit", "massage discount benefit for employees", "massage discount benefits for employees", "massage discount benefit for staff", "massage discount benefits for staff", "massage discount benefit for all staff", "massage discount benefits for all staff", "massage\u2014discount benefit", "massage discount\u2014benefit", "massage\u2014discount benefits", "massage discount\u2014benefits", "massage\u2013discount benefits", "massage discount\u2013benefits", "massage discount-benefits", "massage-discount-benefits", "massage discount-benefits program", "massage-discount benefits program", "massage discount benefit for all employees", "massage discount benefits for all employees", "massage-discount benefit program", "massage-discount benefit plan", "massage-discount benefits plan", "massage discount benefit programs", "massage discount benefits programs", "massage discount benefits-program", "massage\u2013discount benefit program", "massage\u2014discount benefit program", "a massage discount benefit program", "the massage discount benefit program", "a massage discount benefits program", "massage\u2013discount\u2013benefit", "massage\u2013discount\u2013benefits", "massage\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("massage discount benefit.").must).toEqual(onlySql);
  expect(post("massage  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
