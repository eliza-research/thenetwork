import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["referral bonus benefit", "referral bonus benefit program", "referral bonus provided benefit", "referral bonus allowance benefit", "referral bonus stipend benefit", "referral bonus coverage benefit", "referral bonus perk benefit program", "referral bonus access benefit program", "referral bonus benefit provided", "employee referral bonus benefit", "referral bonus benefit program provided", "referral bonus benefits", "referral bonus benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["referral-bonus benefit", "referral-bonus benefit program", "referral bonus benefit package", "includes referral bonus benefit", "free referral bonus benefit", "referral bonus benefit-program", "referral-bonus benefit-program", "referral bonus-benefit", "referral-bonus-benefit", "referral bonus-benefit program", "referral bonus benefit plan", "referral bonus benefit offered", "referral bonus benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("referral bonus benefit.").must).toEqual(onlySql);
  expect(post("referral  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
