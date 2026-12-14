import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["espresso bar benefit", "espresso bar benefit program", "espresso bar provided benefit", "espresso bar allowance benefit", "espresso bar stipend benefit", "espresso bar coverage benefit", "espresso bar perk benefit program", "espresso bar access benefit program", "espresso bar benefit provided", "employee espresso bar benefit", "espresso bar benefit program provided", "espresso bar benefits", "espresso bar benefit included", "espresso bar benefit package", "includes espresso bar benefit", "free espresso bar benefit", "espresso bar benefit-program", "espresso-bar benefit-program", "espresso bar benefit plan", "espresso bar benefit offered", "espresso bar benefits program", "espresso bar-benefit", "espresso-bar benefit", "espresso-bar-benefit", "espresso bar-benefit program", "espresso bar benefits package", "employee espresso bar benefits", "espresso bar benefits included", "espresso-bar benefits", "espresso bar benefits plan", "espresso bar benefits offered", "includes espresso bar benefits", "free espresso bar benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a espresso bar benefit", "the espresso bar benefit", "(espresso bar benefit)", "espresso bar benefit?", "espresso bar benefit:", "espresso bar benefits program provided", "espresso\u2013bar benefit", "a espresso bar benefits", "the espresso bar benefits", "free espresso bar benefits program", "includes espresso bar benefit program", "free espresso bar benefit program", "espresso bar benefit available", "espresso bar benefits available", "employee espresso bar benefits program", "our espresso bar benefit", "with espresso bar benefit", "espresso bar\u2013benefit", "espresso bar benefit for employees", "espresso bar benefits for employees", "espresso bar benefit for all employees", "espresso bar benefits for all employees", "espresso bar benefit for staff", "espresso bar benefits for staff", "espresso bar benefit for all staff", "espresso bar benefits for all staff", "espresso\u2014bar benefit", "espresso bar\u2014benefit", "espresso\u2014bar benefits", "espresso bar\u2014benefits", "espresso\u2013bar benefits", "espresso bar\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("espresso bar benefit.").must).toEqual(onlySql);
  expect(post("espresso  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
