import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["toastmasters benefit", "toastmasters benefit program", "toastmasters provided benefit", "toastmasters allowance benefit", "toastmasters stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["toastmasters coverage benefit", "toastmasters perk benefit program", "toastmasters access benefit program", "toastmasters benefit provided", "employee toastmasters benefit", "toastmasters benefit program provided", "toastmasters benefits", "toastmasters benefit included", "toastmasters-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("toastmasters benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["toastmasters benefit-program", "toastmasters-benefit program", "toastmasters benefit package", "includes toastmasters benefit", "free toastmasters benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("public speaking").must).toEqual([...onlySql, { skill: "public_speaking", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
