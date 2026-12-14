import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["yoga discount benefit", "yoga discount benefit program", "yoga discount provided benefit", "yoga discount allowance benefit", "yoga discount stipend benefit", "yoga discount coverage benefit", "yoga discount perk benefit program", "yoga discount access benefit program", "yoga discount benefit provided", "employee yoga discount benefit", "yoga discount benefit program provided", "yoga discount benefits", "yoga discount benefit included", "yoga discount benefit package", "includes yoga discount benefit", "free yoga discount benefit", "yoga discount benefit-program", "yoga-discount benefit-program", "yoga discount benefit plan", "yoga discount benefit offered", "yoga discount benefits program", "yoga discount-benefit", "yoga-discount benefit", "yoga-discount-benefit", "yoga discount-benefit program", "yoga discount benefits package", "employee yoga discount benefits", "yoga discount benefits included", "yoga-discount benefits", "yoga discount benefits plan", "yoga discount benefits offered", "includes yoga discount benefits", "free yoga discount benefits", "a yoga discount benefit", "the yoga discount benefit", "(yoga discount benefit)", "yoga discount benefit?", "yoga discount benefit:", "yoga discount benefits program provided", "yoga\u2013discount benefit", "a yoga discount benefits", "the yoga discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free yoga discount benefits program", "includes yoga discount benefit program", "free yoga discount benefit program", "yoga discount benefit available", "yoga discount benefits available", "employee yoga discount benefits program", "our yoga discount benefit", "with yoga discount benefit", "yoga discount\u2013benefit", "yoga discount benefit for employees", "yoga discount benefits for employees", "yoga discount benefit for all employees", "yoga discount benefits for all employees", "yoga discount benefit for staff", "yoga discount benefits for staff", "yoga discount benefit for all staff", "yoga discount benefits for all staff", "yoga\u2014discount benefit", "yoga discount\u2014benefit", "yoga\u2014discount benefits", "yoga discount\u2014benefits", "yoga\u2013discount benefits", "yoga discount\u2013benefits", "yoga discount-benefits", "yoga-discount-benefits", "yoga discount-benefits program", "yoga-discount benefits program", "yoga-discount benefit program", "yoga-discount benefit plan", "yoga-discount benefits plan", "yoga discount benefit programs", "yoga discount benefits programs", "yoga discount benefits-program", "yoga\u2013discount benefit program", "yoga\u2014discount benefit program", "a yoga discount benefit program", "the yoga discount benefit program", "a yoga discount benefits program", "yoga\u2013discount\u2013benefit", "yoga\u2013discount\u2013benefits", "yoga\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("yoga discount benefit.").must).toEqual(onlySql);
  expect(post("yoga  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
