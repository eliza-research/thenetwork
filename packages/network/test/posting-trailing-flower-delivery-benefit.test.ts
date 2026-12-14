import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flower delivery benefit", "flower delivery benefit program", "flower delivery provided benefit", "flower delivery allowance benefit", "flower delivery stipend benefit", "flower delivery coverage benefit", "flower delivery perk benefit program", "flower delivery access benefit program", "flower delivery benefit provided", "employee flower delivery benefit", "flower delivery benefit program provided", "flower delivery benefits", "flower delivery benefit included", "flower delivery benefit package", "includes flower delivery benefit", "free flower delivery benefit", "flower delivery benefit-program", "flower-delivery benefit-program", "flower delivery benefit plan", "flower delivery benefit offered", "flower delivery benefits program", "flower delivery-benefit", "flower-delivery benefit", "flower-delivery-benefit", "flower delivery-benefit program", "flower delivery benefits package", "employee flower delivery benefits", "flower delivery benefits included", "flower-delivery benefits", "flower delivery benefits plan", "flower delivery benefits offered", "includes flower delivery benefits", "free flower delivery benefits", "a flower delivery benefit", "the flower delivery benefit", "(flower delivery benefit)", "flower delivery benefit?", "flower delivery benefit:", "flower\u2013delivery benefit", "a flower delivery benefits", "the flower delivery benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free flower delivery benefits program", "includes flower delivery benefit program", "free flower delivery benefit program", "flower delivery benefit available", "flower delivery benefits available", "our flower delivery benefit", "with flower delivery benefit", "flower delivery\u2013benefit", "flower delivery benefit for employees", "flower delivery benefits for employees", "flower delivery benefit for staff", "flower delivery benefits for staff", "flower delivery benefit for all staff", "flower delivery benefits for all staff", "flower\u2014delivery benefit", "flower delivery\u2014benefit", "flower\u2014delivery benefits", "flower delivery\u2014benefits", "flower\u2013delivery benefits", "flower delivery\u2013benefits", "flower delivery-benefits", "flower-delivery-benefits", "flower delivery-benefits program", "flower-delivery benefits program", "flower delivery benefit for all employees", "flower delivery benefits for all employees", "flower-delivery benefit program", "flower-delivery benefit plan", "flower-delivery benefits plan", "flower delivery benefit programs", "flower delivery benefits programs", "flower delivery benefits-program", "flower\u2013delivery benefit program", "flower\u2014delivery benefit program", "a flower delivery benefit program", "the flower delivery benefit program", "a flower delivery benefits program", "flower\u2013delivery\u2013benefit", "flower\u2013delivery\u2013benefits", "flower\u2014delivery\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("flower delivery benefit.").must).toEqual(onlySql);
  expect(post("flower  delivery benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
