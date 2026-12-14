import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pantry stocking benefit", "pantry stocking benefit program", "pantry stocking provided benefit", "pantry stocking allowance benefit", "pantry stocking stipend benefit", "pantry stocking coverage benefit", "pantry stocking perk benefit program", "pantry stocking access benefit program", "pantry stocking benefit provided", "employee pantry stocking benefit", "pantry stocking benefit program provided", "pantry stocking benefits", "pantry stocking benefit included", "pantry stocking benefit package", "includes pantry stocking benefit", "free pantry stocking benefit", "pantry stocking benefit-program", "pantry-stocking benefit-program", "pantry stocking benefit plan", "pantry stocking benefit offered", "pantry stocking benefits program", "pantry stocking-benefit", "pantry-stocking benefit", "pantry-stocking-benefit", "pantry stocking-benefit program", "pantry stocking benefits package", "employee pantry stocking benefits", "pantry stocking benefits included", "pantry-stocking benefits", "pantry stocking benefits plan", "pantry stocking benefits offered", "includes pantry stocking benefits", "free pantry stocking benefits", "pantry-stocking benefit program", "pantry-stocking benefit plan", "pantry-stocking benefits plan", "pantry stocking benefit programs", "pantry stocking benefits programs", "pantry stocking benefits-program", "pantry\u2013stocking benefit program", "pantry\u2014stocking benefit program", "a pantry stocking benefit program", "the pantry stocking benefit program", "a pantry stocking benefits program", "pantry\u2013stocking\u2013benefit", "pantry\u2013stocking\u2013benefits", "pantry\u2014stocking\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a pantry stocking benefit", "the pantry stocking benefit", "(pantry stocking benefit)", "pantry stocking benefit?", "pantry stocking benefit:", "pantry\u2013stocking benefit", "a pantry stocking benefits", "the pantry stocking benefits", "free pantry stocking benefits program", "includes pantry stocking benefit program", "free pantry stocking benefit program", "pantry stocking benefit available", "pantry stocking benefits available", "our pantry stocking benefit", "with pantry stocking benefit", "pantry stocking\u2013benefit", "pantry stocking benefit for employees", "pantry stocking benefits for employees", "pantry stocking benefit for staff", "pantry stocking benefits for staff", "pantry stocking benefit for all staff", "pantry stocking benefits for all staff", "pantry\u2014stocking benefit", "pantry stocking\u2014benefit", "pantry\u2014stocking benefits", "pantry stocking\u2014benefits", "pantry\u2013stocking benefits", "pantry stocking\u2013benefits", "pantry stocking-benefits", "pantry-stocking-benefits", "pantry stocking-benefits program", "pantry-stocking benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pantry stocking benefit.").must).toEqual(onlySql);
  expect(post("pantry  stocking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
