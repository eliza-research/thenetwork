import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["education reimbursement", "tuition benefit", "tuition benefit program", "tuition coverage", "education assistance", "tuition assistance program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["educational assistance", "degree reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("education services").must).toEqual([...onlySql, { skill: "education_services", level: 2 }]);
  expect(post("tuition billing").must).toEqual([...onlySql, { skill: "tuition_billing", level: 2 }]);
  expect(post("education policy").must).toEqual([...onlySql, { skill: "education_policy", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
