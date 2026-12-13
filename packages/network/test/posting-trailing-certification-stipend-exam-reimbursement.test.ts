import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["certification stipend", "certification stipends", "exam reimbursement", "dues reimbursement", "bar dues", "bar dues reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cpa exam reimbursement", "certification stipend program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("exam preparation").must).toEqual([...onlySql, { skill: "exam_preparation", level: 2 }]);
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("test preparation").must).toEqual([...onlySql, { skill: "test_preparation", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
