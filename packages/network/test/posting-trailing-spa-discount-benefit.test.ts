import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["spa discount benefit", "spa discount benefit program", "spa discount provided benefit", "spa discount allowance benefit", "spa discount stipend benefit", "spa discount coverage benefit", "spa discount perk benefit program", "spa discount access benefit program", "spa discount benefit provided", "employee spa discount benefit", "spa discount benefit program provided", "spa discount benefits", "spa discount benefit included", "spa discount benefit package", "includes spa discount benefit", "free spa discount benefit", "spa discount benefit-program", "spa-discount benefit-program", "spa discount benefit plan", "spa discount benefit offered", "spa discount benefits program", "spa discount-benefit", "spa-discount benefit", "spa-discount-benefit", "spa discount-benefit program", "spa discount benefits package", "employee spa discount benefits", "spa discount benefits included", "spa-discount benefits", "spa discount benefits plan", "spa discount benefits offered", "includes spa discount benefits", "free spa discount benefits", "a spa discount benefit", "the spa discount benefit", "(spa discount benefit)", "spa discount benefit?", "spa discount benefit:", "spa discount benefits program provided", "spa\u2013discount benefit", "a spa discount benefits", "the spa discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free spa discount benefits program", "includes spa discount benefit program", "free spa discount benefit program", "spa discount benefit available", "spa discount benefits available", "employee spa discount benefits program", "our spa discount benefit", "with spa discount benefit", "spa discount\u2013benefit", "spa discount benefit for employees", "spa discount benefits for employees", "spa discount benefit for all employees", "spa discount benefits for all employees", "spa discount benefit for staff", "spa discount benefits for staff", "spa discount benefit for all staff", "spa discount benefits for all staff", "spa\u2014discount benefit", "spa discount\u2014benefit", "spa\u2014discount benefits", "spa discount\u2014benefits", "spa\u2013discount benefits", "spa discount\u2013benefits", "spa discount-benefits", "spa-discount-benefits", "spa discount-benefits program", "spa-discount benefits program", "spa-discount benefit program", "spa-discount benefit plan", "spa-discount benefits plan", "spa discount benefit programs", "spa discount benefits programs", "spa discount benefits-program", "spa\u2013discount benefit program", "spa\u2014discount benefit program", "a spa discount benefit program", "the spa discount benefit program", "a spa discount benefits program", "spa\u2013discount\u2013benefit", "spa\u2013discount\u2013benefits", "spa\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("spa discount benefit.").must).toEqual(onlySql);
  expect(post("spa  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
