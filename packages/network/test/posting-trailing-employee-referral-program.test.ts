import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["employee referral program", "employee referral bonus", "referral program", "referral incentive", "referral incentives", "employee referral incentive"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["internal referral program", "internal referral bonus"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("referral management").must).toEqual([...onlySql, { skill: "referral_management", level: 2 }]);
  expect(post("referral marketing").must).toEqual([...onlySql, { skill: "referral_marketing", level: 2 }]);
  expect(post("patient referrals").must).toEqual([...onlySql, { skill: "patient_referrals", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
