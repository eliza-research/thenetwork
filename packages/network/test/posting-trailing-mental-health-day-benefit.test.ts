import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mental health day benefit", "mental health day benefit program", "mental health day provided benefit", "mental health day allowance benefit", "mental health day stipend benefit", "mental health day coverage benefit", "mental health day perk benefit program", "mental health day access benefit program", "mental health day benefit provided", "employee mental health day benefit", "mental health day benefits", "mental health day benefit included", "mental-health-day benefit", "mental-health-day benefit program", "mental health day benefit package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes mental health day benefit", "free mental health day benefit", "mental health day benefit-program", "mental-health-day benefit-program", "mental health day-benefit", "mental health-day benefit", "mental health-day-benefit", "mental-health day benefit", "mental-health day-benefit", "mental-health-day-benefit", "mental health day-benefit program", "mental health day benefit plan", "mental health day benefit offered", "mental health day benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mental health day benefit.").must).toEqual(onlySql);
  expect(post("mental  health day benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
