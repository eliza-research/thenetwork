import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["laundry benefit", "free laundry", "dry-cleaning allowance", "laundry service", "dry cleaning reimbursement", "on-site laundry service"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["laundry allowance", "free dry-cleaning"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["dry-cleaning provided", "on-site dry cleaning", "onsite dry-cleaning", "laundry benefits", "laundry stipend", "dry-cleaning stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("laundry operations").must).toEqual([...onlySql, { skill: "laundry_operations", level: 2 }]);
  expect(post("dry cleaning operations").must).toEqual([...onlySql, { skill: "dry_cleaning_operations", level: 2 }]);
  expect(post("textile care").must).toEqual([...onlySql, { skill: "textile_care", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
