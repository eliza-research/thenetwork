import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["learning platform benefit", "learning platform benefit program", "learning platform provided benefit", "learning platform allowance benefit", "learning platform stipend benefit", "learning platform coverage benefit", "learning platform perk benefit program", "learning platform access benefit program", "learning platform benefit provided", "employee learning platform benefit", "learning platform benefits", "learning platform benefit included", "learning-platform benefit", "learning-platform benefit program", "learning platform benefit package", "includes learning platform benefit", "free learning platform benefit", "learning platform benefit-program", "learning-platform benefit-program", "learning platform-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["learning-platform-benefit", "learning platform-benefit program", "learning platform benefit plan", "learning platform benefit offered", "learning platform benefits program", "learning platform benefits package", "employee learning platform benefits", "learning platform benefits included", "learning-platform benefits", "learning platform benefits plan", "learning platform benefits offered", "includes learning platform benefits", "free learning platform benefits", "a learning platform benefit", "the learning platform benefit", "(learning platform benefit)", "learning platform benefit?", "learning platform benefit:", "learning\u2013platform benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("learning platform benefit.").must).toEqual(onlySql);
  expect(post("learning  platform benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
