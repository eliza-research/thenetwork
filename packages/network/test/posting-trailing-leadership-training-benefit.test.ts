import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["leadership training benefit", "leadership training benefit program", "leadership training provided benefit", "leadership training allowance benefit", "leadership training stipend benefit", "leadership training coverage benefit", "leadership training perk benefit program", "leadership training benefit provided", "employee leadership training benefit", "leadership training benefits", "leadership training benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["leadership-training benefit", "leadership-training benefit program", "leadership training benefit package", "includes leadership training benefit", "free leadership training benefit", "leadership training benefit-program", "leadership-training benefit-program", "leadership training-benefit", "leadership-training-benefit", "leadership training-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("leadership training benefit.").must).toEqual(onlySql);
  expect(post("leadership  training benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("leadership development").must).toEqual([...onlySql, { skill: "leadership_development", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
