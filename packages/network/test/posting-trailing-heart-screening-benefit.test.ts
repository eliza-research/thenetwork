import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["heart screening benefit", "heart screening benefit program", "heart screening provided benefit", "heart screening allowance benefit", "heart screening stipend benefit", "heart screening coverage benefit", "heart screening perk benefit program", "heart screening access benefit program", "heart screening benefit provided", "employee heart screening benefit", "heart screening benefit program provided", "heart screening benefits", "heart screening benefit included", "heart screening benefit package", "includes heart screening benefit", "free heart screening benefit", "heart screening benefit-program", "heart-screening benefit-program", "heart screening benefit plan", "heart screening benefit offered", "heart screening benefits program", "heart screening-benefit", "heart-screening benefit", "heart-screening-benefit", "heart screening-benefit program", "heart screening benefits package", "employee heart screening benefits", "heart screening benefits included", "heart-screening benefits", "heart screening benefits plan", "heart screening benefits offered", "includes heart screening benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free heart screening benefits", "a heart screening benefit", "the heart screening benefit", "(heart screening benefit)", "heart screening benefit?", "heart screening benefit:", "heart\u2013screening benefit", "a heart screening benefits", "the heart screening benefits", "free heart screening benefits program", "includes heart screening benefit program", "free heart screening benefit program", "heart screening benefit available", "heart screening benefits available", "our heart screening benefit", "with heart screening benefit", "heart screening\u2013benefit", "heart screening benefit for employees", "heart screening benefits for employees", "heart screening benefit for staff", "heart screening benefits for staff", "heart screening benefit for all staff", "heart screening benefits for all staff", "heart\u2014screening benefit", "heart screening\u2014benefit", "heart\u2014screening benefits", "heart screening\u2014benefits", "heart\u2013screening benefits", "heart screening\u2013benefits", "heart screening-benefits", "heart-screening-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("heart screening benefit.").must).toEqual(onlySql);
  expect(post("heart  screening benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
