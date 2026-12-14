import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["journal subscription benefit", "journal subscription benefit program", "journal subscription provided benefit", "journal subscription allowance benefit", "journal subscription stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["journal subscription coverage benefit", "journal subscription benefit provided", "employee journal subscription benefit", "journal subscription benefits", "journal subscription benefit included", "journal-subscription benefit", "journal-subscription benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("journal subscription benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["journal subscription-benefit", "journal-subscription-benefit", "journal subscription benefit-program", "journal-subscription benefit-program", "journal subscription-benefit program", "journal subscription benefit package", "includes journal subscription benefit", "free journal subscription benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("research analysis").must).toEqual([...onlySql, { skill: "research_analysis", level: 2 }]);
  expect(post("content writing").must).toEqual([...onlySql, { skill: "content_writing", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
