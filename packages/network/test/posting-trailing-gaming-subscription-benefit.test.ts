import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gaming subscription benefit", "gaming subscription benefit program", "gaming subscription provided benefit", "gaming subscription allowance benefit", "gaming subscription stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["gaming subscription coverage benefit", "gaming subscription perk benefit program", "gaming subscription benefit provided", "employee gaming subscription benefit", "gaming subscription benefits", "gaming subscription benefit included", "gaming-subscription benefit", "gaming-subscription benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("gaming subscription benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["gaming subscription-benefit", "gaming-subscription-benefit", "gaming subscription benefit-program", "gaming-subscription benefit-program", "gaming subscription-benefit program", "gaming subscription benefit package", "includes gaming subscription benefit", "free gaming subscription benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("game development").must).toEqual([...onlySql, { skill: "game_development", level: 2 }]);
  expect(post("content creation").must).toEqual([...onlySql, { skill: "content_creation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
