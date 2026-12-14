import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["legal consultation benefit", "legal consultation benefit program", "legal consultation provided benefit", "legal consultation allowance benefit", "legal consultation stipend benefit", "legal consultation coverage benefit", "legal consultation perk benefit program", "legal consultation benefit provided", "employee legal consultation benefit", "legal consultation benefits", "legal consultation benefit included", "legal-consultation benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["legal-consultation benefit program", "legal consultation benefit package", "includes legal consultation benefit", "free legal consultation benefit", "legal consultation benefit-program", "legal-consultation benefit-program", "legal consultation-benefit", "legal-consultation-benefit", "legal consultation-benefit program", "legal consultation benefit plan", "legal consultation benefit offered", "legal consultation benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("legal consultation benefit.").must).toEqual(onlySql);
  expect(post("legal  consultation benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("document preparation").must).toEqual([...onlySql, { skill: "document_preparation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
