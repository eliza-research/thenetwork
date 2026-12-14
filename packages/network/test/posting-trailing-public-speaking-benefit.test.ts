import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["public speaking benefit", "public speaking benefit program", "public speaking provided benefit", "public speaking allowance benefit", "public speaking stipend benefit", "public speaking coverage benefit", "public speaking perk benefit program", "public speaking access benefit program", "public speaking benefit provided", "employee public speaking benefit", "public speaking benefit program provided", "public speaking benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["public speaking benefit included", "public-speaking benefit", "public-speaking benefit program", "public speaking benefit package", "includes public speaking benefit", "free public speaking benefit", "public speaking benefit-program", "public-speaking benefit-program", "public speaking-benefit", "public-speaking-benefit", "public speaking-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("public speaking benefit.").must).toEqual(onlySql);
  expect(post("public  speaking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("public speaking").must).toEqual([...onlySql, { skill: "public_speaking", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
