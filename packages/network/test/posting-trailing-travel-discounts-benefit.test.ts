import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["travel discounts benefit", "travel discounts benefit program", "travel discounts provided benefit", "travel discounts allowance benefit", "travel discounts stipend benefit", "travel discounts coverage benefit", "travel discounts perk benefit program", "travel discounts access benefit program", "travel discounts benefit provided", "employee travel discounts benefit", "travel discounts benefits", "travel discounts benefit included", "travel discounts benefit package", "includes travel discounts benefit", "free travel discounts benefit", "travel discounts benefit-program", "travel-discounts benefit-program", "travel discounts benefit plan", "travel discounts benefit offered", "travel discounts benefits program", "travel discounts-benefit", "travel-discounts benefit", "travel-discounts-benefit", "travel discounts-benefit program", "travel discounts benefits package", "employee travel discounts benefits", "travel discounts benefits included", "travel-discounts benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["travel discounts benefits plan", "travel discounts benefits offered", "includes travel discounts benefits", "free travel discounts benefits", "a travel discounts benefit", "the travel discounts benefit", "(travel discounts benefit)", "travel discounts benefit?", "travel discounts benefit:", "travel\u2013discounts benefit", "a travel discounts benefits", "the travel discounts benefits", "free travel discounts benefits program", "free travel discounts benefit program", "travel discounts benefit available", "travel discounts benefits available", "our travel discounts benefit", "with travel discounts benefit", "travel discounts\u2013benefit", "travel discounts benefit for employees", "travel discounts benefits for employees", "travel discounts benefit for staff", "travel discounts benefits for staff", "travel discounts benefit for all staff", "travel discounts benefits for all staff", "travel\u2014discounts benefit", "travel discounts\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("travel discounts benefit.").must).toEqual(onlySql);
  expect(post("travel  discounts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
