import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mobile stipend", "data plan reimbursement", "home internet stipend", "broadband stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["broadband allowance", "mobile phone stipend", "data stipend", "mobile allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("mobile development").must).toEqual([...onlySql, { skill: "mobile_development", level: 2 }]);
  expect(post("network engineering").must).toEqual([...onlySql, { skill: "network_engineering", level: 2 }]);
  expect(post("telecommunications").must).toEqual([...onlySql, { skill: "telecommunications", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
