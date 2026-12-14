import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hotel discounts benefit", "hotel discounts benefit program", "hotel discounts provided benefit", "hotel discounts allowance benefit", "hotel discounts stipend benefit", "hotel discounts coverage benefit", "hotel discounts perk benefit program", "hotel discounts access benefit program", "hotel discounts benefit provided", "employee hotel discounts benefit", "hotel discounts benefit program provided", "hotel discounts benefits", "hotel discounts benefit included", "hotel discounts benefit package", "includes hotel discounts benefit", "free hotel discounts benefit", "hotel discounts benefit-program", "hotel-discounts benefit-program", "hotel discounts benefit plan", "hotel discounts benefit offered", "hotel discounts benefits program", "hotel discounts-benefit", "hotel-discounts benefit", "hotel-discounts-benefit", "hotel discounts-benefit program", "hotel discounts benefits package", "employee hotel discounts benefits", "hotel discounts benefits included", "hotel-discounts benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hotel discounts benefits plan", "hotel discounts benefits offered", "includes hotel discounts benefits", "free hotel discounts benefits", "a hotel discounts benefit", "the hotel discounts benefit", "(hotel discounts benefit)", "hotel discounts benefit?", "hotel discounts benefit:", "hotel\u2013discounts benefit", "a hotel discounts benefits", "the hotel discounts benefits", "free hotel discounts benefits program", "includes hotel discounts benefit program", "free hotel discounts benefit program", "hotel discounts benefit available", "hotel discounts benefits available", "our hotel discounts benefit", "with hotel discounts benefit", "hotel discounts\u2013benefit", "hotel discounts benefit for employees", "hotel discounts benefits for employees", "hotel discounts benefit for staff", "hotel discounts benefits for staff", "hotel discounts benefit for all staff", "hotel discounts benefits for all staff", "hotel\u2014discounts benefit", "hotel discounts\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hotel discounts benefit.").must).toEqual(onlySql);
  expect(post("hotel  discounts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
