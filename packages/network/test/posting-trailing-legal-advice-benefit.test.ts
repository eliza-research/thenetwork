import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["legal advice benefit", "legal advice benefit program", "legal advice provided benefit", "legal advice allowance benefit", "legal advice stipend benefit", "legal advice coverage benefit", "legal advice perk benefit program", "legal advice access benefit program", "legal advice benefit provided", "employee legal advice benefit", "legal advice benefit program provided", "legal advice benefits", "legal advice benefit included", "legal advice benefit package", "includes legal advice benefit", "free legal advice benefit", "legal advice benefit-program", "legal-advice benefit-program", "legal advice benefit plan", "legal advice benefit offered", "legal advice benefits program", "legal advice-benefit", "legal-advice benefit", "legal-advice-benefit", "legal advice-benefit program", "legal advice benefits package", "employee legal advice benefits", "legal advice benefits included", "legal-advice benefits", "legal advice benefits plan", "legal advice benefits offered", "includes legal advice benefits", "free legal advice benefits", "a legal advice benefit", "the legal advice benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(legal advice benefit)", "legal advice benefit?", "legal advice benefit:", "legal advice benefits program provided", "legal\u2013advice benefit", "a legal advice benefits", "the legal advice benefits", "free legal advice benefits program", "includes legal advice benefit program", "free legal advice benefit program", "legal advice benefit available", "legal advice benefits available", "employee legal advice benefits program", "our legal advice benefit", "with legal advice benefit", "legal advice\u2013benefit", "legal advice benefit for employees", "legal advice benefits for employees", "legal advice benefit for all employees", "legal advice benefits for all employees", "legal advice benefit for staff", "legal advice benefits for staff", "legal advice benefit for all staff", "legal advice benefits for all staff", "legal\u2014advice benefit", "legal advice\u2014benefit", "legal\u2014advice benefits", "legal advice\u2014benefits", "legal\u2013advice benefits", "legal advice\u2013benefits", "legal advice-benefits", "legal-advice-benefits", "legal advice-benefits program", "legal-advice benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("legal advice benefit.").must).toEqual(onlySql);
  expect(post("legal  advice benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("document preparation").must).toEqual([...onlySql, { skill: "document_preparation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
