import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flight discounts benefit", "flight discounts benefit program", "flight discounts provided benefit", "flight discounts allowance benefit", "flight discounts stipend benefit", "flight discounts coverage benefit", "flight discounts perk benefit program", "flight discounts access benefit program", "flight discounts benefit provided", "employee flight discounts benefit", "flight discounts benefits", "flight discounts benefit included", "flight discounts benefit package", "includes flight discounts benefit", "free flight discounts benefit", "flight discounts benefit-program", "flight-discounts benefit-program", "flight discounts benefit plan", "flight discounts benefit offered", "flight discounts benefits program", "flight discounts-benefit", "flight-discounts benefit", "flight-discounts-benefit", "flight discounts-benefit program", "flight discounts benefits package", "employee flight discounts benefits", "flight discounts benefits included", "flight-discounts benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["flight discounts benefits plan", "flight discounts benefits offered", "includes flight discounts benefits", "free flight discounts benefits", "a flight discounts benefit", "the flight discounts benefit", "(flight discounts benefit)", "flight discounts benefit?", "flight discounts benefit:", "flight\u2013discounts benefit", "a flight discounts benefits", "the flight discounts benefits", "free flight discounts benefits program", "free flight discounts benefit program", "flight discounts benefit available", "flight discounts benefits available", "our flight discounts benefit", "with flight discounts benefit", "flight discounts\u2013benefit", "flight discounts benefit for employees", "flight discounts benefits for employees", "flight discounts benefit for staff", "flight discounts benefits for staff", "flight discounts benefit for all staff", "flight discounts benefits for all staff", "flight\u2014discounts benefit", "flight discounts\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("flight discounts benefit.").must).toEqual(onlySql);
  expect(post("flight  discounts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
