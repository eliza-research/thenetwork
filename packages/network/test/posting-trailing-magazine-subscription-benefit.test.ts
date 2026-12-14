import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["magazine subscription benefit", "magazine subscription benefit program", "magazine subscription provided benefit", "magazine subscription allowance benefit", "magazine subscription stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["magazine subscription coverage benefit", "magazine subscription benefit provided", "employee magazine subscription benefit", "magazine subscription benefits", "magazine subscription benefit included", "magazine-subscription benefit", "magazine-subscription benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("magazine subscription benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["magazine subscription-benefit", "magazine-subscription-benefit", "magazine subscription benefit-program", "magazine-subscription benefit-program", "magazine subscription-benefit program", "magazine subscription benefit package", "includes magazine subscription benefit", "free magazine subscription benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("content writing").must).toEqual([...onlySql, { skill: "content_writing", level: 2 }]);
  expect(post("media relations").must).toEqual([...onlySql, { skill: "media_relations", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
