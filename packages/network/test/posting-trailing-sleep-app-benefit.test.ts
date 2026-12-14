import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sleep app benefit", "sleep app benefit program", "sleep app provided benefit", "sleep app allowance benefit", "sleep app stipend benefit", "sleep app coverage benefit", "sleep app perk benefit program", "sleep app access benefit program", "sleep app benefit provided", "employee sleep app benefit", "sleep app benefit program provided", "sleep app benefits", "sleep app benefit included", "sleep app benefit package", "includes sleep app benefit", "free sleep app benefit", "sleep app benefit-program", "sleep-app benefit-program", "sleep app benefit plan", "sleep app benefit offered", "sleep app benefits program", "sleep app-benefit", "sleep-app benefit", "sleep-app-benefit", "sleep app-benefit program", "sleep app benefits package", "employee sleep app benefits", "sleep app benefits included", "sleep-app benefits", "sleep app benefits plan", "sleep app benefits offered", "includes sleep app benefits", "free sleep app benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a sleep app benefit", "the sleep app benefit", "(sleep app benefit)", "sleep app benefit?", "sleep app benefit:", "sleep app benefits program provided", "sleep\u2013app benefit", "a sleep app benefits", "the sleep app benefits", "free sleep app benefits program", "includes sleep app benefit program", "free sleep app benefit program", "sleep app benefit available", "sleep app benefits available", "employee sleep app benefits program", "our sleep app benefit", "with sleep app benefit", "sleep app\u2013benefit", "sleep app benefit for employees", "sleep app benefits for employees", "sleep app benefit for all employees", "sleep app benefits for all employees", "sleep app benefit for staff", "sleep app benefits for staff", "sleep app benefit for all staff", "sleep app benefits for all staff", "sleep\u2014app benefit", "sleep app\u2014benefit", "sleep\u2014app benefits", "sleep app\u2014benefits", "sleep\u2013app benefits", "sleep app\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sleep app benefit.").must).toEqual(onlySql);
  expect(post("sleep  app benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
