import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hsa", "health savings account", "fsa", "flexible spending account", "pension plan", "403b", "roth 401k"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pet insurance", "legal insurance", "accident insurance", "employee assistance program", "wellness program", "mental health benefits", "esop"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("hsa administration").must).toEqual([...onlySql, { skill: "hsa_administration", level: 2 }]);
  expect(post("pension administration").must).toEqual([...onlySql, { skill: "pension_administration", level: 2 }]);
  expect(post("pet insurance sales").must).toEqual([...onlySql, { skill: "pet_insurance_sales", level: 2 }]);
  expect(post("wellness program management").must).toEqual([...onlySql, { skill: "wellness_program_management", level: 2 }]);
  expect(post("mental health counseling").must).toEqual([...onlySql, { skill: "mental_health_counseling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
