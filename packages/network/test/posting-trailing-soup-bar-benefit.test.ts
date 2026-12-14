import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["soup bar benefit", "soup bar benefit program", "soup bar provided benefit", "soup bar allowance benefit", "soup bar stipend benefit", "soup bar coverage benefit", "soup bar perk benefit program", "soup bar access benefit program", "soup bar benefit provided", "employee soup bar benefit", "soup bar benefit program provided", "soup bar benefits", "soup bar benefit included", "soup bar benefit package", "includes soup bar benefit", "free soup bar benefit", "soup bar benefit-program", "soup-bar benefit-program", "soup bar benefit plan", "soup bar benefit offered", "soup bar benefits program", "soup bar-benefit", "soup-bar benefit", "soup-bar-benefit", "soup bar-benefit program", "soup bar benefits package", "employee soup bar benefits", "soup bar benefits included", "soup-bar benefits", "soup bar benefits plan", "soup bar benefits offered", "includes soup bar benefits", "free soup bar benefits", "a soup bar benefit", "soup-bar benefit program", "soup-bar benefit plan", "soup-bar benefits plan", "soup bar benefit programs", "soup bar benefits programs", "soup bar benefits-program", "soup\u2013bar benefit program", "soup\u2014bar benefit program", "a soup bar benefit program", "the soup bar benefit program", "a soup bar benefits program", "soup\u2013bar\u2013benefit", "soup\u2013bar\u2013benefits", "soup\u2014bar\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the soup bar benefit", "(soup bar benefit)", "soup bar benefit?", "soup bar benefit:", "soup bar benefits program provided", "soup\u2013bar benefit", "a soup bar benefits", "the soup bar benefits", "free soup bar benefits program", "includes soup bar benefit program", "free soup bar benefit program", "soup bar benefit available", "soup bar benefits available", "employee soup bar benefits program", "our soup bar benefit", "with soup bar benefit", "soup bar\u2013benefit", "soup bar benefit for employees", "soup bar benefits for employees", "soup bar benefit for all employees", "soup bar benefits for all employees", "soup bar benefit for staff", "soup bar benefits for staff", "soup bar benefit for all staff", "soup bar benefits for all staff", "soup\u2014bar benefit", "soup bar\u2014benefit", "soup\u2014bar benefits", "soup bar\u2014benefits", "soup\u2013bar benefits", "soup bar\u2013benefits", "soup bar-benefits", "soup-bar-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("soup bar benefit.").must).toEqual(onlySql);
  expect(post("soup  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
