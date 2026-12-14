import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["four day week benefit", "four day week benefit program", "four day week provided benefit", "four day week allowance benefit", "four day week stipend benefit", "four day week coverage benefit", "four day week perk benefit program", "four day week access benefit program", "four day week benefit provided", "employee four day week benefit", "four day week benefit program provided", "four day week benefits", "four day week benefit included", "four day week benefit package", "includes four day week benefit", "free four day week benefit", "four day week benefit-program", "four-day-week benefit-program", "four day week benefit plan", "four day week benefit offered", "four day week benefits program", "four day week-benefit", "four day-week benefit", "four day-week-benefit", "four-day week benefit", "four-day week-benefit", "four-day-week benefit", "four-day-week-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["four day week-benefit program", "four day week benefits package", "employee four day week benefits", "four day week benefits included", "four-day-week benefits", "four day week benefits plan", "four day week benefits offered", "includes four day week benefits", "free four day week benefits", "a four day week benefit", "the four day week benefit", "(four day week benefit)", "four day week benefit?", "four day week benefit:", "four day week benefits program provided", "four\u2013day week benefit", "a four day week benefits", "the four day week benefits", "free four day week benefits program", "includes four day week benefit program", "free four day week benefit program", "four day week benefit available", "four day week benefits available", "employee four day week benefits program", "our four day week benefit", "with four day week benefit", "four day week\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("four day week benefit.").must).toEqual(onlySql);
  expect(post("four  day week benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
