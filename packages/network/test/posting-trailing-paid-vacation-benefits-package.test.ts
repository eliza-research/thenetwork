import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["paid vacation", "paid vacation days", "vacation allowance", "benefits package", "medical insurance", "medical insurance coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["premium health insurance", "vacation benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("vacation planning").must).toEqual([...onlySql, { skill: "vacation_planning", level: 2 }]);
  expect(post("medical billing").must).toEqual([...onlySql, { skill: "medical_billing", level: 2 }]);
  expect(post("insurance sales").must).toEqual([...onlySql, { skill: "insurance_sales", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
