import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ice cream benefit", "ice cream benefit program", "ice cream provided benefit", "ice cream allowance benefit", "ice cream stipend benefit", "ice cream coverage benefit", "ice cream perk benefit program", "ice cream access benefit program", "ice cream benefit provided", "employee ice cream benefit", "ice cream benefit program provided", "ice cream benefits", "ice cream benefit included", "ice cream benefit package", "includes ice cream benefit", "free ice cream benefit", "ice cream benefit-program", "ice-cream benefit-program", "ice cream benefit plan", "ice cream benefit offered", "ice cream benefits program", "ice cream-benefit", "ice-cream benefit", "ice-cream-benefit", "ice cream-benefit program", "ice cream benefits package", "employee ice cream benefits", "ice cream benefits included", "ice-cream benefits", "ice cream benefits plan", "ice cream benefits offered", "includes ice cream benefits", "free ice cream benefits", "a ice cream benefit", "ice-cream benefit program", "ice-cream benefit plan", "ice-cream benefits plan", "ice cream benefit programs", "ice cream benefits programs", "ice cream benefits-program", "ice\u2013cream benefit program", "ice\u2014cream benefit program", "a ice cream benefit program", "the ice cream benefit program", "a ice cream benefits program", "ice\u2013cream\u2013benefit", "ice\u2013cream\u2013benefits", "ice\u2014cream\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the ice cream benefit", "(ice cream benefit)", "ice cream benefit?", "ice cream benefit:", "ice cream benefits program provided", "ice\u2013cream benefit", "a ice cream benefits", "the ice cream benefits", "free ice cream benefits program", "includes ice cream benefit program", "free ice cream benefit program", "ice cream benefit available", "ice cream benefits available", "employee ice cream benefits program", "our ice cream benefit", "with ice cream benefit", "ice cream\u2013benefit", "ice cream benefit for employees", "ice cream benefits for employees", "ice cream benefit for all employees", "ice cream benefits for all employees", "ice cream benefit for staff", "ice cream benefits for staff", "ice cream benefit for all staff", "ice cream benefits for all staff", "ice\u2014cream benefit", "ice cream\u2014benefit", "ice\u2014cream benefits", "ice cream\u2014benefits", "ice\u2013cream benefits", "ice cream\u2013benefits", "ice cream-benefits", "ice-cream-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ice cream benefit.").must).toEqual(onlySql);
  expect(post("ice  cream benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
