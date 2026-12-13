import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["down-payment assistance", "down payment assistance", "home-buying assistance", "homebuyer assistance", "first-time homebuyer program", "mortgage assistance program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["home buying program", "home-buying benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["down-payment benefit", "down-payment program", "homebuyer program", "homebuyer benefit", "first-time homebuyer assistance", "mortgage assistance", "home purchase assistance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("mortgage underwriting").must).toEqual([...onlySql, { skill: "mortgage_underwriting", level: 2 }]);
  expect(post("home-buying counseling").must).toEqual([...onlySql, { skill: "home_buying_counseling", level: 2 }]);
  expect(post("loan processing").must).toEqual([...onlySql, { skill: "loan_processing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
