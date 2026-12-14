import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company hoodie benefit", "company hoodie benefit program", "company hoodie provided benefit", "company hoodie allowance benefit", "company hoodie stipend benefit", "company hoodie coverage benefit", "company hoodie perk benefit program", "company hoodie access benefit program", "company hoodie benefit provided", "employee company hoodie benefit", "company hoodie benefit program provided", "company hoodie benefits", "company hoodie benefit included", "company hoodie benefit package", "includes company hoodie benefit", "free company hoodie benefit", "company hoodie benefit-program", "company-hoodie benefit-program", "company hoodie benefit plan", "company hoodie benefit offered", "company hoodie benefits program", "company hoodie-benefit", "company-hoodie benefit", "company-hoodie-benefit", "company hoodie-benefit program", "company hoodie benefits package", "employee company hoodie benefits", "company hoodie benefits included", "company-hoodie benefits", "company hoodie benefits plan", "company hoodie benefits offered", "includes company hoodie benefits", "free company hoodie benefits", "a company hoodie benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the company hoodie benefit", "(company hoodie benefit)", "company hoodie benefit?", "company hoodie benefit:", "company hoodie benefits program provided", "company\u2013hoodie benefit", "a company hoodie benefits", "the company hoodie benefits", "free company hoodie benefits program", "includes company hoodie benefit program", "free company hoodie benefit program", "company hoodie benefit available", "company hoodie benefits available", "employee company hoodie benefits program", "our company hoodie benefit", "with company hoodie benefit", "company hoodie\u2013benefit", "company hoodie benefit for employees", "company hoodie benefits for employees", "company hoodie benefit for all employees", "company hoodie benefit for staff", "company hoodie benefits for staff", "company hoodie benefit for all staff", "company hoodie benefits for all staff", "company\u2014hoodie benefit", "company hoodie\u2014benefit", "company\u2014hoodie benefits", "company hoodie\u2014benefits", "company\u2013hoodie benefits", "company hoodie\u2013benefits", "company hoodie-benefits", "company-hoodie-benefits", "company hoodie-benefits program", "company-hoodie benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("company hoodie benefit.").must).toEqual(onlySql);
  expect(post("company  hoodie benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
