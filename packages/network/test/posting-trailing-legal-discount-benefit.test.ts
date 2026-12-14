import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["legal discount benefit", "legal discount benefit program", "legal discount provided benefit", "legal discount allowance benefit", "legal discount stipend benefit", "legal discount coverage benefit", "legal discount perk benefit program", "legal discount access benefit program", "legal discount benefit provided", "employee legal discount benefit", "legal discount benefit program provided", "legal discount benefits", "legal discount benefit included", "legal discount benefit package", "includes legal discount benefit", "free legal discount benefit", "legal discount benefit-program", "legal-discount benefit-program", "legal discount benefit plan", "legal discount benefit offered", "legal discount benefits program", "legal discount-benefit", "legal-discount benefit", "legal-discount-benefit", "legal discount-benefit program", "legal discount benefits package", "employee legal discount benefits", "legal discount benefits included", "legal-discount benefits", "legal discount benefits plan", "legal discount benefits offered", "includes legal discount benefits", "free legal discount benefits", "a legal discount benefit", "the legal discount benefit", "(legal discount benefit)", "legal discount benefit?", "legal discount benefit:", "legal discount benefits program provided", "legal\u2013discount benefit", "a legal discount benefits", "the legal discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free legal discount benefits program", "includes legal discount benefit program", "free legal discount benefit program", "legal discount benefit available", "legal discount benefits available", "employee legal discount benefits program", "our legal discount benefit", "with legal discount benefit", "legal discount\u2013benefit", "legal discount benefit for employees", "legal discount benefits for employees", "legal discount benefit for all employees", "legal discount benefit for staff", "legal discount benefits for staff", "legal discount benefit for all staff", "legal discount benefits for all staff", "legal\u2014discount benefit", "legal discount\u2014benefit", "legal\u2014discount benefits", "legal discount\u2014benefits", "legal\u2013discount benefits", "legal discount\u2013benefits", "legal discount-benefits", "legal-discount-benefits", "legal discount-benefits program", "legal-discount benefits program", "legal discount benefits for all employees", "legal-discount benefit program", "legal-discount benefit plan", "legal-discount benefits plan", "legal discount benefit programs", "legal discount benefits programs", "legal discount benefits-program", "legal\u2013discount benefit program", "legal\u2014discount benefit program", "a legal discount benefit program", "the legal discount benefit program", "a legal discount benefits program", "legal\u2013discount\u2013benefit", "legal\u2013discount\u2013benefits", "legal\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("legal discount benefit.").must).toEqual(onlySql);
  expect(post("legal  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("document preparation").must).toEqual([...onlySql, { skill: "document_preparation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
