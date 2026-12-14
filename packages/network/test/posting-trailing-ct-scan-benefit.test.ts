import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ct scan benefit", "ct scan benefit program", "ct scan provided benefit", "ct scan allowance benefit", "ct scan stipend benefit", "ct scan coverage benefit", "ct scan perk benefit program", "ct scan access benefit program", "ct scan benefit provided", "employee ct scan benefit", "ct scan benefit program provided", "ct scan benefits", "ct scan benefit included", "ct scan benefit package", "includes ct scan benefit", "free ct scan benefit", "ct scan benefit-program", "ct-scan benefit-program", "ct scan benefit plan", "ct scan benefit offered", "ct scan benefits program", "ct scan-benefit", "ct-scan benefit", "ct-scan-benefit", "ct scan-benefit program", "ct scan benefits package", "employee ct scan benefits", "ct scan benefits included", "ct-scan benefits", "ct scan benefits plan", "ct scan benefits offered", "includes ct scan benefits", "free ct scan benefits", "a ct scan benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the ct scan benefit", "(ct scan benefit)", "ct scan benefit?", "ct scan benefit:", "ct scan benefits program provided", "ct\u2013scan benefit", "a ct scan benefits", "the ct scan benefits", "free ct scan benefits program", "includes ct scan benefit program", "free ct scan benefit program", "ct scan benefit available", "ct scan benefits available", "employee ct scan benefits program", "our ct scan benefit", "with ct scan benefit", "ct scan\u2013benefit", "ct scan benefit for employees", "ct scan benefits for employees", "ct scan benefit for all employees", "ct scan benefits for all employees", "ct scan benefit for staff", "ct scan benefits for staff", "ct scan benefit for all staff", "ct scan benefits for all staff", "ct\u2014scan benefit", "ct scan\u2014benefit", "ct\u2014scan benefits", "ct scan\u2014benefits", "ct\u2013scan benefits", "ct scan\u2013benefits", "ct scan-benefits", "ct-scan-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ct scan benefit.").must).toEqual(onlySql);
  expect(post("ct  scan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
