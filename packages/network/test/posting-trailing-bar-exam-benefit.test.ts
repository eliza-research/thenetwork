import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bar exam benefit", "bar exam benefit program", "bar exam provided benefit", "bar exam allowance benefit", "bar exam stipend benefit", "bar exam coverage benefit", "bar exam perk benefit program", "bar exam access benefit program", "bar exam benefit provided", "employee bar exam benefit", "bar exam benefit program provided", "bar exam benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["bar exam benefit included", "bar-exam benefit", "bar-exam benefit program", "bar exam benefit package", "includes bar exam benefit", "free bar exam benefit", "bar exam benefit-program", "bar-exam benefit-program", "bar exam-benefit", "bar-exam-benefit", "bar exam-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bar exam benefit.").must).toEqual(onlySql);
  expect(post("bar  exam benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("document preparation").must).toEqual([...onlySql, { skill: "document_preparation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
