import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ebook subscription benefit", "ebook subscription benefit program", "ebook subscription provided benefit", "ebook subscription allowance benefit", "ebook subscription stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["ebook subscription coverage benefit", "ebook subscription perk benefit program", "ebook subscription benefit provided", "employee ebook subscription benefit", "ebook subscription benefits", "ebook subscription benefit included", "ebook-subscription benefit", "ebook-subscription benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("ebook subscription benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["ebook subscription-benefit", "ebook-subscription-benefit", "ebook subscription benefit-program", "ebook-subscription benefit-program", "ebook subscription-benefit program", "ebook subscription benefit package", "includes ebook subscription benefit", "free ebook subscription benefit", "e-book subscription benefit", "e-book subscription benefit program", "e-books subscription benefit", "e-book subscription benefits", "e-book subscription benefit included", "e-book subscription benefit provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("content writing").must).toEqual([...onlySql, { skill: "content_writing", level: 2 }]);
  expect(post("library services").must).toEqual([...onlySql, { skill: "library_services", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
