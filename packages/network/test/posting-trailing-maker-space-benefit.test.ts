import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["maker space benefit", "maker space benefit program", "maker space provided benefit", "maker space allowance benefit", "maker space stipend benefit", "maker space coverage benefit", "maker space perk benefit program", "maker space access benefit program", "maker space benefit provided", "employee maker space benefit", "maker space benefit program provided", "maker space benefits", "maker space benefit included", "maker space benefit package", "includes maker space benefit", "free maker space benefit", "maker space benefit-program", "maker-space benefit-program", "maker space benefit plan", "maker space benefit offered", "maker space benefits program", "maker space-benefit", "maker-space benefit", "maker-space-benefit", "maker space-benefit program", "maker space benefits package", "employee maker space benefits", "maker space benefits included", "maker-space benefits", "maker space benefits plan", "maker space benefits offered", "includes maker space benefits", "free maker space benefits", "a maker space benefit", "the maker space benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(maker space benefit)", "maker space benefit?", "maker space benefit:", "maker space benefits program provided", "maker\u2013space benefit", "a maker space benefits", "the maker space benefits", "free maker space benefits program", "includes maker space benefit program", "free maker space benefit program", "maker space benefit available", "maker space benefits available", "employee maker space benefits program", "our maker space benefit", "with maker space benefit", "maker space\u2013benefit", "maker space benefit for employees", "maker space benefits for employees", "maker space benefit for all employees", "maker space benefits for all employees", "maker space benefit for staff", "maker space benefits for staff", "maker space benefit for all staff", "maker space benefits for all staff", "maker\u2014space benefit", "maker space\u2014benefit", "maker\u2014space benefits", "maker space\u2014benefits", "maker\u2013space benefits", "maker space\u2013benefits", "maker space-benefits", "maker-space-benefits", "maker space-benefits program", "maker-space benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("maker space benefit.").must).toEqual(onlySql);
  expect(post("maker  space benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
