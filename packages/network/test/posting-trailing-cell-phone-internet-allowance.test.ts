import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cell phone allowance", "mobile phone allowance", "phone bill reimbursement", "internet allowance", "home internet reimbursement", "home internet allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["internet reimbursement", "cell phone reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("phone support").must).toEqual([...onlySql, { skill: "phone_support", level: 2 }]);
  expect(post("internet marketing").must).toEqual([...onlySql, { skill: "internet_marketing", level: 2 }]);
  expect(post("mobile development").must).toEqual([...onlySql, { skill: "mobile_development", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
