import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["skin screening benefit", "skin screening benefit program", "skin screening provided benefit", "skin screening allowance benefit", "skin screening stipend benefit", "skin screening coverage benefit", "skin screening perk benefit program", "skin screening access benefit program", "skin screening benefit provided", "employee skin screening benefit", "skin screening benefit program provided", "skin screening benefits", "skin screening benefit included", "skin screening benefit package", "includes skin screening benefit", "free skin screening benefit", "skin screening benefit-program", "skin-screening benefit-program", "skin screening benefit plan", "skin screening benefit offered", "skin screening benefits program", "skin screening-benefit", "skin-screening benefit", "skin-screening-benefit", "skin screening-benefit program", "skin screening benefits package", "employee skin screening benefits", "skin screening benefits included", "skin-screening benefits", "skin screening benefits plan", "skin screening benefits offered", "includes skin screening benefits", "free skin screening benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a skin screening benefit", "the skin screening benefit", "(skin screening benefit)", "skin screening benefit?", "skin screening benefit:", "skin screening benefits program provided", "skin\u2013screening benefit", "a skin screening benefits", "the skin screening benefits", "free skin screening benefits program", "includes skin screening benefit program", "free skin screening benefit program", "skin screening benefit available", "skin screening benefits available", "employee skin screening benefits program", "our skin screening benefit", "with skin screening benefit", "skin screening\u2013benefit", "skin screening benefit for employees", "skin screening benefits for employees", "skin screening benefit for all employees", "skin screening benefit for staff", "skin screening benefits for staff", "skin screening benefit for all staff", "skin screening benefits for all staff", "skin\u2014screening benefit", "skin screening\u2014benefit", "skin\u2014screening benefits", "skin screening\u2014benefits", "skin\u2013screening benefits", "skin screening\u2013benefits", "skin screening-benefits", "skin-screening-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("skin screening benefit.").must).toEqual(onlySql);
  expect(post("skin  screening benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
