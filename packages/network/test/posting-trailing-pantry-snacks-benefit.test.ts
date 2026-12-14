import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pantry snacks benefit", "pantry snacks benefit program", "pantry snacks provided benefit", "pantry snacks allowance benefit", "pantry snacks stipend benefit", "pantry snacks coverage benefit", "pantry snacks perk benefit program", "pantry snacks access benefit program", "pantry snacks benefit provided", "employee pantry snacks benefit", "pantry snacks benefit program provided", "pantry snacks benefits", "pantry snacks benefit included", "pantry snacks benefit package", "includes pantry snacks benefit", "free pantry snacks benefit", "pantry snacks benefit-program", "pantry-snacks benefit-program", "pantry snacks benefit plan", "pantry snacks benefit offered", "pantry snacks benefits program", "pantry snacks-benefit", "pantry-snacks benefit", "pantry-snacks-benefit", "pantry snacks-benefit program", "pantry snacks benefits package", "employee pantry snacks benefits", "pantry snacks benefits included", "pantry-snacks benefits", "pantry snacks benefits plan", "pantry snacks benefits offered", "includes pantry snacks benefits", "free pantry snacks benefits", "a pantry snacks benefit", "the pantry snacks benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(pantry snacks benefit)", "pantry snacks benefit?", "pantry snacks benefit:", "pantry snacks benefits program provided", "pantry\u2013snacks benefit", "a pantry snacks benefits", "the pantry snacks benefits", "free pantry snacks benefits program", "includes pantry snacks benefit program", "free pantry snacks benefit program", "pantry snacks benefit available", "pantry snacks benefits available", "employee pantry snacks benefits program", "our pantry snacks benefit", "with pantry snacks benefit", "pantry snacks\u2013benefit", "pantry snacks benefit for employees", "pantry snacks benefits for employees", "pantry snacks benefit for all employees", "pantry snacks benefits for all employees", "pantry snacks benefit for staff", "pantry snacks benefits for staff", "pantry snacks benefit for all staff", "pantry snacks benefits for all staff", "pantry\u2014snacks benefit", "pantry snacks\u2014benefit", "pantry\u2014snacks benefits", "pantry snacks\u2014benefits", "pantry\u2013snacks benefits", "pantry snacks\u2013benefits", "pantry snacks-benefits", "pantry-snacks-benefits", "pantry snacks-benefits program", "pantry-snacks benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pantry snacks benefit.").must).toEqual(onlySql);
  expect(post("pantry  snacks benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
