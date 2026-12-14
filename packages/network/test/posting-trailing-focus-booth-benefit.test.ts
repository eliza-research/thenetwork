import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["focus booth benefit", "focus booth benefit program", "focus booth provided benefit", "focus booth allowance benefit", "focus booth stipend benefit", "focus booth coverage benefit", "focus booth perk benefit program", "focus booth access benefit program", "focus booth benefit provided", "employee focus booth benefit", "focus booth benefit program provided", "focus booth benefits", "focus booth benefit included", "focus booth benefit package", "includes focus booth benefit", "free focus booth benefit", "focus booth benefit-program", "focus-booth benefit-program", "focus booth benefit plan", "focus booth benefit offered", "focus booth benefits program", "focus booth-benefit", "focus-booth benefit", "focus-booth-benefit", "focus booth-benefit program", "focus booth benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee focus booth benefits", "focus booth benefits included", "focus-booth benefits", "focus booth benefits plan", "focus booth benefits offered", "includes focus booth benefits", "free focus booth benefits", "a focus booth benefit", "the focus booth benefit", "(focus booth benefit)", "focus booth benefit?", "focus booth benefit:", "focus booth benefits program provided", "focus\u2013booth benefit", "a focus booth benefits", "the focus booth benefits", "free focus booth benefits program", "includes focus booth benefit program", "free focus booth benefit program", "focus booth benefit available", "focus booth benefits available", "employee focus booth benefits program", "our focus booth benefit", "with focus booth benefit", "focus booth\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("focus booth benefit.").must).toEqual(onlySql);
  expect(post("focus  booth benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
