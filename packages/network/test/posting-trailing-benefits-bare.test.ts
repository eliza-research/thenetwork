import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing bare retirement or insurance clause is not a must-have skill", () => {
  for (const tail of ["401k", "health insurance", "dental insurance", "vision insurance", "life insurance", "disability insurance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing bare time-off clause is not a must-have skill", () => {
  for (const tail of ["paid time off", "pto", "unlimited vacation", "flexible pto", "company holidays"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("health insurance administration").must)
    .toEqual([...onlySql, { skill: "health_insurance_administration", level: 2 }]);
  expect(post("insurance sales").must)
    .toEqual([...onlySql, { skill: "insurance_sales", level: 2 }]);
  expect(post("pto management").must)
    .toEqual([...onlySql, { skill: "pto_management", level: 2 }]);
  expect(post("life insurance underwriting").must)
    .toEqual([...onlySql, { skill: "life_insurance_underwriting", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
