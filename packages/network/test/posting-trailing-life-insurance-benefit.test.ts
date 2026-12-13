import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["life insurance benefit", "life insurance benefits", "life insurance coverage", "supplemental life insurance", "ad&d", "ad&d insurance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["accidental death insurance", "accidental death benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("life insurance sales").must).toEqual([...onlySql, { skill: "life_insurance_sales", level: 2 }]);
  expect(post("underwriting").must).toEqual([...onlySql, { skill: "underwriting", level: 2 }]);
  expect(post("actuarial science").must).toEqual([...onlySql, { skill: "actuarial_science", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
