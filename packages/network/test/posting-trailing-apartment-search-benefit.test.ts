import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["apartment search benefit", "apartment search benefit program", "apartment search provided benefit", "apartment search allowance benefit", "apartment search stipend benefit", "apartment search coverage benefit", "apartment search perk benefit program", "apartment search access benefit program", "apartment search benefit provided", "employee apartment search benefit", "apartment search benefits", "apartment search benefit included", "apartment search benefit package", "includes apartment search benefit", "free apartment search benefit", "apartment search benefit-program", "apartment-search benefit-program", "apartment search benefit plan", "apartment search benefit offered", "apartment search benefits program", "apartment search-benefit", "apartment-search benefit", "apartment-search-benefit", "apartment search-benefit program", "apartment search benefits package", "employee apartment search benefits", "apartment search benefits included", "apartment-search benefits", "apartment search benefits plan", "apartment search benefits offered", "includes apartment search benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free apartment search benefits", "a apartment search benefit", "the apartment search benefit", "(apartment search benefit)", "apartment search benefit?", "apartment search benefit:", "apartment\u2013search benefit", "a apartment search benefits", "the apartment search benefits", "free apartment search benefits program", "free apartment search benefit program", "apartment search benefit available", "apartment search benefits available", "our apartment search benefit", "with apartment search benefit", "apartment search\u2013benefit", "apartment search benefit for employees", "apartment search benefits for employees", "apartment search benefit for staff", "apartment search benefits for staff", "apartment search benefit for all staff", "apartment search benefits for all staff", "apartment\u2014search benefit", "apartment search\u2014benefit", "apartment\u2014search benefits", "apartment search\u2014benefits", "apartment\u2013search benefits", "apartment search\u2013benefits", "apartment search-benefits", "apartment-search-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("apartment search benefit.").must).toEqual(onlySql);
  expect(post("apartment  search benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
