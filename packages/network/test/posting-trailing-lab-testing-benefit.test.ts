import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lab testing benefit", "lab testing benefit program", "lab testing provided benefit", "lab testing allowance benefit", "lab testing stipend benefit", "lab testing coverage benefit", "lab testing perk benefit program", "lab testing access benefit program", "lab testing benefit provided", "employee lab testing benefit", "lab testing benefit program provided", "lab testing benefits", "lab testing benefit included", "lab testing benefit package", "includes lab testing benefit", "free lab testing benefit", "lab testing benefit-program", "lab-testing benefit-program", "lab testing benefit plan", "lab testing benefit offered", "lab testing benefits program", "lab testing-benefit", "lab-testing benefit", "lab-testing-benefit", "lab testing-benefit program", "lab testing benefits package", "employee lab testing benefits", "lab testing benefits included", "lab-testing benefits", "lab testing benefits plan", "lab testing benefits offered", "includes lab testing benefits", "free lab testing benefits", "a lab testing benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the lab testing benefit", "(lab testing benefit)", "lab testing benefit?", "lab testing benefit:", "lab testing benefits program provided", "lab\u2013testing benefit", "a lab testing benefits", "the lab testing benefits", "free lab testing benefits program", "includes lab testing benefit program", "free lab testing benefit program", "lab testing benefit available", "lab testing benefits available", "employee lab testing benefits program", "our lab testing benefit", "with lab testing benefit", "lab testing\u2013benefit", "lab testing benefit for employees", "lab testing benefits for employees", "lab testing benefit for all employees", "lab testing benefits for all employees", "lab testing benefit for staff", "lab testing benefits for staff", "lab testing benefit for all staff", "lab testing benefits for all staff", "lab\u2014testing benefit", "lab testing\u2014benefit", "lab\u2014testing benefits", "lab testing\u2014benefits", "lab\u2013testing benefits", "lab testing\u2013benefits", "lab testing-benefits", "lab-testing-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lab testing benefit.").must).toEqual(onlySql);
  expect(post("lab  testing benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
