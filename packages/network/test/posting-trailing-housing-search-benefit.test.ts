import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["housing search benefit", "housing search benefit program", "housing search provided benefit", "housing search allowance benefit", "housing search stipend benefit", "housing search coverage benefit", "housing search perk benefit program", "housing search access benefit program", "housing search benefit provided", "employee housing search benefit", "housing search benefit program provided", "housing search benefits", "housing search benefit included", "housing search benefit package", "includes housing search benefit", "free housing search benefit", "housing search benefit-program", "housing-search benefit-program", "housing search benefit plan", "housing search benefit offered", "housing search benefits program", "housing search-benefit", "housing-search benefit", "housing-search-benefit", "housing search-benefit program", "housing search benefits package", "employee housing search benefits", "housing search benefits included", "housing-search benefits", "housing search benefits plan", "housing search benefits offered", "includes housing search benefits", "free housing search benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a housing search benefit", "the housing search benefit", "(housing search benefit)", "housing search benefit?", "housing search benefit:", "housing search benefits program provided", "housing\u2013search benefit", "a housing search benefits", "the housing search benefits", "free housing search benefits program", "includes housing search benefit program", "free housing search benefit program", "housing search benefit available", "housing search benefits available", "employee housing search benefits program", "our housing search benefit", "with housing search benefit", "housing search\u2013benefit", "housing search benefit for employees", "housing search benefits for employees", "housing search benefit for all employees", "housing search benefit for staff", "housing search benefits for staff", "housing search benefit for all staff", "housing search benefits for all staff", "housing\u2014search benefit", "housing search\u2014benefit", "housing\u2014search benefits", "housing search\u2014benefits", "housing\u2013search benefits", "housing search\u2013benefits", "housing search-benefits", "housing-search-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("housing search benefit.").must).toEqual(onlySql);
  expect(post("housing  search benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
