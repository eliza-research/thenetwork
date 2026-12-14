import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["eldercare discount benefit", "eldercare discount benefit program", "eldercare discount provided benefit", "eldercare discount allowance benefit", "eldercare discount stipend benefit", "eldercare discount coverage benefit", "eldercare discount perk benefit program", "eldercare discount benefit provided", "employee eldercare discount benefit", "eldercare discount benefits", "eldercare discount benefit included", "eldercare discount benefit package", "includes eldercare discount benefit", "free eldercare discount benefit", "eldercare discount benefit-program", "eldercare-discount benefit-program", "eldercare discount benefit plan", "eldercare discount benefit offered", "eldercare discount benefits program", "eldercare discount-benefit", "eldercare-discount benefit", "eldercare-discount-benefit", "eldercare discount-benefit program", "eldercare discount benefits package", "employee eldercare discount benefits", "eldercare discount benefits included", "eldercare-discount benefits", "eldercare discount benefits plan", "eldercare discount benefits offered", "includes eldercare discount benefits", "free eldercare discount benefits", "a eldercare discount benefit", "the eldercare discount benefit", "(eldercare discount benefit)", "eldercare discount benefit?", "eldercare discount benefit:", "eldercare\u2013discount benefit", "a eldercare discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the eldercare discount benefits", "free eldercare discount benefits program", "free eldercare discount benefit program", "eldercare discount benefit available", "eldercare discount benefits available", "our eldercare discount benefit", "with eldercare discount benefit", "eldercare discount\u2013benefit", "eldercare discount benefit for employees", "eldercare discount benefit for staff", "eldercare discount benefits for staff", "eldercare discount benefit for all staff", "eldercare\u2014discount benefit", "eldercare discount\u2014benefit", "eldercare\u2014discount benefits", "eldercare discount\u2014benefits", "eldercare\u2013discount benefits", "eldercare discount\u2013benefits", "eldercare discount-benefits", "eldercare-discount-benefits", "eldercare discount-benefits program", "eldercare-discount benefits program", "eldercare discount benefit for all employees", "eldercare discount benefits for all employees", "eldercare-discount benefit program", "eldercare-discount benefit plan", "eldercare-discount benefits plan", "eldercare discount benefit programs", "eldercare discount benefits programs", "eldercare discount benefits-program", "eldercare\u2013discount benefit program", "eldercare\u2014discount benefit program", "a eldercare discount benefit program", "the eldercare discount benefit program", "a eldercare discount benefits program", "eldercare\u2013discount\u2013benefit", "eldercare\u2013discount\u2013benefits", "eldercare\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("eldercare discount benefit.").must).toEqual(onlySql);
  expect(post("eldercare  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
