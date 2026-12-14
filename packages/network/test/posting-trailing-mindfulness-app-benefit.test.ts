import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mindfulness app benefit", "mindfulness app benefit program", "mindfulness app provided benefit", "mindfulness app allowance benefit", "mindfulness app stipend benefit", "mindfulness app coverage benefit", "mindfulness app perk benefit program", "mindfulness app access benefit program", "mindfulness app benefit provided", "employee mindfulness app benefit", "mindfulness app benefit program provided", "mindfulness app benefits", "mindfulness app benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mindfulness-app benefit", "mindfulness-app benefit program", "mindfulness app benefit package", "includes mindfulness app benefit", "free mindfulness app benefit", "mindfulness app benefit-program", "mindfulness-app benefit-program", "mindfulness app-benefit", "mindfulness-app-benefit", "mindfulness app-benefit program", "mindfulness app benefit plan", "mindfulness app benefit offered", "mindfulness app benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mindfulness app benefit.").must).toEqual(onlySql);
  expect(post("mindfulness  app benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
