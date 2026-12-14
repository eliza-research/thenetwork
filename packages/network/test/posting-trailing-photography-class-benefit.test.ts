import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["photography class benefit", "photography class benefit program", "photography class provided benefit", "photography class allowance benefit", "photography class stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["photography class coverage benefit", "photography class perk benefit program", "photography class access benefit program", "photography class benefit provided", "employee photography class benefit", "photography class benefits", "photography class benefit included", "photography-class benefit", "photography-class benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("photography class benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["photography class-benefit", "photography-class-benefit", "photography class benefit-program", "photography-class benefit-program", "photography class-benefit program", "photography class benefit package", "includes photography class benefit", "free photography class benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("photo editing").must).toEqual([...onlySql, { skill: "photo_editing", level: 2 }]);
  expect(post("content creation").must).toEqual([...onlySql, { skill: "content_creation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
