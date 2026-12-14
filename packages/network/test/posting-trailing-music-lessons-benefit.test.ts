import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["music lessons benefit", "music lessons benefit program", "music lessons provided benefit", "music lessons allowance benefit", "music lessons stipend benefit", "music lessons coverage benefit", "music lessons perk benefit program", "music lessons access benefit program", "music lessons benefit provided", "employee music lessons benefit", "music lessons benefit program provided", "music lessons benefits", "music lessons benefit included", "music lessons benefit package", "includes music lessons benefit", "free music lessons benefit", "music lessons benefit-program", "music-lessons benefit-program", "music lessons benefit plan", "music lessons benefit offered", "music lessons benefits program", "music lessons-benefit", "music-lessons benefit", "music-lessons-benefit", "music lessons-benefit program", "music lessons benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee music lessons benefits", "music lessons benefits included", "music-lessons benefits", "music lessons benefits plan", "music lessons benefits offered", "includes music lessons benefits", "free music lessons benefits", "a music lessons benefit", "the music lessons benefit", "(music lessons benefit)", "music lessons benefit?", "music lessons benefit:", "music lessons benefits program provided", "music\u2013lessons benefit", "a music lessons benefits", "the music lessons benefits", "free music lessons benefits program", "includes music lessons benefit program", "free music lessons benefit program", "music lessons benefit available", "music lessons benefits available", "employee music lessons benefits program", "our music lessons benefit", "with music lessons benefit", "music lessons\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("music lessons benefit.").must).toEqual(onlySql);
  expect(post("music  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
