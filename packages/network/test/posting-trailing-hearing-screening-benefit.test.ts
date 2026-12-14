import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hearing screening benefit", "hearing screening benefit program", "hearing screening provided benefit", "hearing screening allowance benefit", "hearing screening stipend benefit", "hearing screening coverage benefit", "hearing screening perk benefit program", "hearing screening access benefit program", "hearing screening benefit provided", "employee hearing screening benefit", "hearing screening benefits", "hearing screening benefit included", "hearing screening benefit package", "includes hearing screening benefit", "free hearing screening benefit", "hearing screening benefit-program", "hearing-screening benefit-program", "hearing screening benefit plan", "hearing screening benefit offered", "hearing screening benefits program", "hearing screening-benefit", "hearing-screening benefit", "hearing-screening-benefit", "hearing screening-benefit program", "hearing screening benefits package", "employee hearing screening benefits", "hearing screening benefits included", "hearing-screening benefits", "hearing screening benefits plan", "hearing screening benefits offered", "includes hearing screening benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free hearing screening benefits", "a hearing screening benefit", "the hearing screening benefit", "(hearing screening benefit)", "hearing screening benefit?", "hearing screening benefit:", "hearing\u2013screening benefit", "a hearing screening benefits", "the hearing screening benefits", "free hearing screening benefits program", "free hearing screening benefit program", "hearing screening benefit available", "hearing screening benefits available", "our hearing screening benefit", "with hearing screening benefit", "hearing screening\u2013benefit", "hearing screening benefit for employees", "hearing screening benefits for employees", "hearing screening benefit for staff", "hearing screening benefits for staff", "hearing screening benefit for all staff", "hearing screening benefits for all staff", "hearing\u2014screening benefit", "hearing screening\u2014benefit", "hearing\u2014screening benefits", "hearing screening\u2014benefits", "hearing\u2013screening benefits", "hearing screening\u2013benefits", "hearing screening-benefits", "hearing-screening-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hearing screening benefit.").must).toEqual(onlySql);
  expect(post("hearing  screening benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
