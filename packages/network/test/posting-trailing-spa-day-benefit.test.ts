import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["spa day benefit", "spa day benefit program", "spa day provided benefit", "spa day allowance benefit", "spa day stipend benefit", "spa day coverage benefit", "spa day perk benefit program", "spa day access benefit program", "spa day benefit provided", "employee spa day benefit", "spa day benefit program provided", "spa day benefits", "spa day benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["spa-day benefit", "spa-day benefit program", "spa day benefit package", "includes spa day benefit", "free spa day benefit", "spa day benefit-program", "spa-day benefit-program", "spa day-benefit", "spa-day-benefit", "spa day-benefit program", "spa day benefit plan", "spa day benefit offered", "spa day benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("spa day benefit.").must).toEqual(onlySql);
  expect(post("spa  day benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
