import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing leave clause is not a must-have skill", () => {
  for (const tail of ["sick leave", "parental leave", "maternity leave", "paternity leave",
    "bereavement leave", "paid parental leave", "generous parental leave", "volunteer time off",
    "sabbatical program", "paid sabbatical"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing stipend or budget clause is not a must-have skill", () => {
  for (const tail of ["home office stipend", "wellness stipend", "phone stipend", "internet stipend",
    "monthly stipend", "learning budget", "conference budget", "book allowance",
    "employee discounts", "referral bonuses", "referral bonus program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("leave, budget and discount skills survive", () => {
  expect(post("leave management").must)
    .toEqual([...onlySql, { skill: "leave_management", level: 2 }]);
  expect(post("budget management").must)
    .toEqual([...onlySql, { skill: "budget_management", level: 2 }]);
  expect(post("discount pricing").must)
    .toEqual([...onlySql, { skill: "discount_pricing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
