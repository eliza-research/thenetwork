import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["seminar pass benefit", "seminar pass benefit program", "seminar pass provided benefit", "seminar pass allowance benefit", "seminar pass stipend benefit", "seminar pass coverage benefit", "seminar pass perk benefit program", "seminar pass access benefit program", "seminar pass benefit provided", "employee seminar pass benefit", "seminar pass benefit program provided", "seminar pass benefits", "seminar pass benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["seminar-pass benefit", "seminar-pass benefit program", "seminar pass benefit package", "includes seminar pass benefit", "free seminar pass benefit", "seminar pass benefit-program", "seminar-pass benefit-program", "seminar pass-benefit", "seminar-pass-benefit", "seminar pass-benefit program", "seminar pass benefit plan", "seminar pass benefit offered", "seminar pass benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("seminar pass benefit.").must).toEqual(onlySql);
  expect(post("seminar  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
