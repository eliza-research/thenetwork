import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["license renewal benefit", "license renewal benefit program", "license renewal provided benefit", "license renewal allowance benefit", "license renewal stipend benefit", "license renewal coverage benefit", "license renewal perk benefit program", "license renewal access benefit program", "license renewal benefit provided", "employee license renewal benefit", "license renewal benefit program provided", "license renewal benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["license renewal benefit included", "license-renewal benefit", "license-renewal benefit program", "license renewal benefit package", "includes license renewal benefit", "free license renewal benefit", "license renewal benefit-program", "license-renewal benefit-program", "license renewal-benefit", "license-renewal-benefit", "license renewal-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("license renewal benefit.").must).toEqual(onlySql);
  expect(post("license  renewal benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("document preparation").must).toEqual([...onlySql, { skill: "document_preparation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
