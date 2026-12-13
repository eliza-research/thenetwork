import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["licensing fee", "licensing fees", "license fee", "license renewal", "license renewal coverage", "licensing fees covered", "licensing fee reimbursement", "license renewal reimbursement", "licensing fees paid", "license renewal fees covered", "board exam reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["exam fee reimbursement", "licensing fee covered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("licensing compliance").must).toEqual([...onlySql, { skill: "licensing_compliance", level: 2 }]);
  expect(post("license management").must).toEqual([...onlySql, { skill: "license_management", level: 2 }]);
  expect(post("exam preparation").must).toEqual([...onlySql, { skill: "exam_preparation", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
