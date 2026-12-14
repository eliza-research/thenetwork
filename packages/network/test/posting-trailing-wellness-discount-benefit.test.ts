import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wellness discount benefit", "wellness discount benefit program", "wellness discount provided benefit", "wellness discount allowance benefit", "wellness discount stipend benefit", "wellness discount coverage benefit", "wellness discount perk benefit program", "wellness discount access benefit program", "wellness discount benefit provided", "employee wellness discount benefit", "wellness discount benefits", "wellness discount benefit included", "wellness discount benefit package", "includes wellness discount benefit", "free wellness discount benefit", "wellness discount benefit-program", "wellness-discount benefit-program", "wellness discount benefit plan", "wellness discount benefit offered", "wellness discount benefits program", "wellness discount-benefit", "wellness-discount benefit", "wellness-discount-benefit", "wellness discount-benefit program", "wellness discount benefits package", "employee wellness discount benefits", "wellness discount benefits included", "wellness-discount benefits", "wellness discount benefits plan", "wellness discount benefits offered", "includes wellness discount benefits", "free wellness discount benefits", "a wellness discount benefit", "the wellness discount benefit", "(wellness discount benefit)", "wellness discount benefit?", "wellness discount benefit:", "wellness\u2013discount benefit", "a wellness discount benefits", "the wellness discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free wellness discount benefits program", "free wellness discount benefit program", "wellness discount benefit available", "wellness discount benefits available", "our wellness discount benefit", "with wellness discount benefit", "wellness discount\u2013benefit", "wellness discount benefit for employees", "wellness discount benefits for employees", "wellness discount benefit for staff", "wellness discount benefits for staff", "wellness discount benefit for all staff", "wellness discount benefits for all staff", "wellness\u2014discount benefit", "wellness discount\u2014benefit", "wellness\u2014discount benefits", "wellness discount\u2014benefits", "wellness\u2013discount benefits", "wellness discount\u2013benefits", "wellness discount-benefits", "wellness-discount-benefits", "wellness discount-benefits program", "wellness-discount benefits program", "wellness discount benefit for all employees", "wellness discount benefits for all employees", "wellness-discount benefit program", "wellness-discount benefit plan", "wellness-discount benefits plan", "wellness discount benefit programs", "wellness discount benefits programs", "wellness discount benefits-program", "wellness\u2013discount benefit program", "wellness\u2014discount benefit program", "a wellness discount benefit program", "the wellness discount benefit program", "a wellness discount benefits program", "wellness\u2013discount\u2013benefit", "wellness\u2013discount\u2013benefits", "wellness\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wellness discount benefit.").must).toEqual(onlySql);
  expect(post("wellness  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
