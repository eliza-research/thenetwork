import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coffee subscription benefit", "coffee subscription benefit program", "coffee subscription provided benefit", "coffee subscription allowance benefit", "coffee subscription stipend benefit", "coffee subscription coverage benefit", "coffee subscription perk benefit program", "coffee subscription benefit provided", "employee coffee subscription benefit", "coffee subscription benefits", "coffee subscription benefit included", "coffee subscription benefit package", "includes coffee subscription benefit", "free coffee subscription benefit", "coffee subscription benefit-program", "coffee-subscription benefit-program", "coffee subscription benefit plan", "coffee subscription benefit offered", "coffee subscription benefits program", "coffee subscription-benefit", "coffee-subscription benefit", "coffee-subscription-benefit", "coffee subscription-benefit program", "coffee subscription benefits package", "employee coffee subscription benefits", "coffee subscription benefits included", "coffee-subscription benefits", "coffee subscription benefits plan", "coffee subscription benefits offered", "coffee-subscription benefit program", "coffee-subscription benefit plan", "coffee-subscription benefits plan", "coffee subscription benefit programs", "coffee subscription benefits programs", "coffee subscription benefits-program", "coffee\u2013subscription benefit program", "coffee\u2014subscription benefit program", "a coffee subscription benefit program", "the coffee subscription benefit program", "a coffee subscription benefits program", "coffee\u2013subscription\u2013benefit", "coffee\u2013subscription\u2013benefits", "coffee\u2014subscription\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes coffee subscription benefits", "free coffee subscription benefits", "a coffee subscription benefit", "the coffee subscription benefit", "(coffee subscription benefit)", "coffee subscription benefit?", "coffee subscription benefit:", "coffee\u2013subscription benefit", "a coffee subscription benefits", "the coffee subscription benefits", "free coffee subscription benefit program", "coffee subscription benefit available", "coffee subscription benefits available", "our coffee subscription benefit", "with coffee subscription benefit", "coffee subscription\u2013benefit", "coffee subscription benefit for staff", "coffee subscription benefits for staff", "coffee\u2014subscription benefit", "coffee subscription\u2014benefit", "coffee\u2014subscription benefits", "coffee subscription\u2014benefits", "coffee\u2013subscription benefits", "coffee subscription\u2013benefits", "coffee subscription-benefits", "coffee-subscription-benefits", "coffee subscription-benefits program", "coffee-subscription benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coffee subscription benefit.").must).toEqual(onlySql);
  expect(post("coffee  subscription benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
