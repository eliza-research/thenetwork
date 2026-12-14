import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coding bootcamp benefit", "coding bootcamp benefit program", "coding bootcamp provided benefit", "coding bootcamp allowance benefit", "coding bootcamp stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coding bootcamp coverage benefit", "coding bootcamp perk benefit program", "coding bootcamp access benefit program", "coding bootcamp benefit provided", "employee coding bootcamp benefit", "coding bootcamp benefit program provided", "coding bootcamp benefits", "coding bootcamp benefit included", "coding-bootcamp benefit", "coding-bootcamp benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("coding bootcamp benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["coding bootcamp-benefit", "coding-bootcamp-benefit", "coding bootcamp benefit-program", "coding-bootcamp benefit-program", "coding bootcamp-benefit program", "coding bootcamp benefit package", "includes coding bootcamp benefit", "free coding bootcamp benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("software development").must).toEqual([...onlySql, { skill: "software_development", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
