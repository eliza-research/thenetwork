import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["donation matching", "matching gifts", "matching gift", "charitable giving match", "gift matching", "identity theft protection"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["credit monitoring", "prepaid legal", "prepaid legal plan", "charitable donation matching"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("donation processing").must).toEqual([...onlySql, { skill: "donation_processing", level: 2 }]);
  expect(post("credit analysis").must).toEqual([...onlySql, { skill: "credit_analysis", level: 2 }]);
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("gift planning").must).toEqual([...onlySql, { skill: "gift_planning", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
