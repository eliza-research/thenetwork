import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["audiobook subscription benefit", "audiobook subscription benefit program", "audiobook subscription provided benefit", "audiobook subscription allowance benefit", "audiobook subscription stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["audiobook subscription coverage benefit", "audiobook subscription benefit provided", "employee audiobook subscription benefit", "audiobook subscription benefits", "audiobook subscription benefit included", "audiobook-subscription benefit", "audiobook-subscription benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("audiobook subscription benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["audiobook subscription-benefit", "audiobook-subscription-benefit", "audiobook subscription benefit-program", "audiobook-subscription benefit-program", "audiobook subscription-benefit program", "audiobook subscription benefit package", "includes audiobook subscription benefit", "free audiobook subscription benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("content writing").must).toEqual([...onlySql, { skill: "content_writing", level: 2 }]);
  expect(post("media relations").must).toEqual([...onlySql, { skill: "media_relations", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
