import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["healthy snacks benefit", "healthy snacks benefit program", "healthy snacks provided benefit", "healthy snacks allowance benefit", "healthy snacks stipend benefit", "healthy snacks coverage benefit", "healthy snacks perk benefit program", "healthy snacks access benefit program", "healthy snacks benefit provided", "employee healthy snacks benefit", "healthy snacks benefit program provided", "healthy snacks benefits", "healthy snacks benefit included", "healthy snacks benefit package", "includes healthy snacks benefit", "free healthy snacks benefit", "healthy snacks benefit-program", "healthy-snacks benefit-program", "healthy snacks benefit plan", "healthy snacks benefit offered", "healthy snacks benefits program", "healthy snacks-benefit", "healthy-snacks benefit", "healthy-snacks-benefit", "healthy snacks-benefit program", "healthy snacks benefits package", "employee healthy snacks benefits", "healthy snacks benefits included", "healthy-snacks benefits", "healthy snacks benefits plan", "healthy snacks benefits offered", "includes healthy snacks benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free healthy snacks benefits", "a healthy snacks benefit", "the healthy snacks benefit", "(healthy snacks benefit)", "healthy snacks benefit?", "healthy snacks benefit:", "healthy snacks benefits program provided", "healthy\u2013snacks benefit", "a healthy snacks benefits", "the healthy snacks benefits", "free healthy snacks benefits program", "includes healthy snacks benefit program", "free healthy snacks benefit program", "healthy snacks benefit available", "healthy snacks benefits available", "employee healthy snacks benefits program", "our healthy snacks benefit", "with healthy snacks benefit", "healthy snacks\u2013benefit", "healthy snacks benefit for employees", "healthy snacks benefits for employees", "healthy snacks benefit for all employees", "healthy snacks benefit for staff", "healthy snacks benefits for staff", "healthy snacks benefit for all staff", "healthy snacks benefits for all staff", "healthy\u2014snacks benefit", "healthy snacks\u2014benefit", "healthy\u2014snacks benefits", "healthy snacks\u2014benefits", "healthy\u2013snacks benefits", "healthy snacks\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("healthy snacks benefit.").must).toEqual(onlySql);
  expect(post("healthy  snacks benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
