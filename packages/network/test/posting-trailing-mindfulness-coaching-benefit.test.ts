import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mindfulness coaching benefit", "mindfulness coaching benefit program", "mindfulness coaching provided benefit", "mindfulness coaching allowance benefit", "mindfulness coaching stipend benefit", "mindfulness coaching coverage benefit", "mindfulness coaching benefit provided", "employee mindfulness coaching benefit", "mindfulness coaching benefits", "mindfulness coaching benefit included", "mindfulness coaching benefit package", "includes mindfulness coaching benefit", "free mindfulness coaching benefit", "mindfulness coaching benefit-program", "mindfulness-coaching benefit-program", "mindfulness coaching benefit plan", "mindfulness coaching benefit offered", "mindfulness coaching benefits program", "mindfulness coaching-benefit", "mindfulness-coaching benefit", "mindfulness-coaching-benefit", "mindfulness coaching-benefit program", "mindfulness coaching benefits package", "employee mindfulness coaching benefits", "mindfulness coaching benefits included", "mindfulness-coaching benefits", "mindfulness coaching benefits plan", "mindfulness coaching benefits offered", "includes mindfulness coaching benefits", "free mindfulness coaching benefits", "a mindfulness coaching benefit", "the mindfulness coaching benefit", "(mindfulness coaching benefit)", "mindfulness coaching benefit?", "mindfulness coaching benefit:", "mindfulness\u2013coaching benefit", "a mindfulness coaching benefits", "including mindfulness coaching benefit", "including mindfulness coaching benefits", "includes a mindfulness coaching benefit", "including a mindfulness coaching benefit", "your mindfulness coaching benefit", "mindfulness coaching benefit packages", "mindfulness coaching benefit plans", "mindfulness coaching benefits packages", "mindfulness coaching benefits plans", "mindfulness coaching benefit for members", "mindfulness coaching benefit for workers", "mindfulness\u2014coaching\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the mindfulness coaching benefits", "mindfulness coaching benefit available", "mindfulness coaching benefits available", "our mindfulness coaching benefit", "with mindfulness coaching benefit", "mindfulness coaching\u2013benefit", "mindfulness coaching benefit for staff", "mindfulness coaching benefits for staff", "mindfulness\u2014coaching benefit", "mindfulness coaching\u2014benefit", "mindfulness\u2014coaching benefits", "mindfulness coaching\u2014benefits", "mindfulness\u2013coaching benefits", "mindfulness coaching\u2013benefits", "mindfulness coaching-benefits", "mindfulness-coaching-benefits", "mindfulness coaching-benefits program", "mindfulness-coaching benefits program", "mindfulness coaching benefit for all employees", "mindfulness coaching benefits for all employees", "mindfulness-coaching benefit program", "mindfulness-coaching benefit plan", "mindfulness-coaching benefits plan", "mindfulness coaching benefit programs", "mindfulness coaching benefits programs", "mindfulness coaching benefits-program", "mindfulness\u2013coaching benefit program", "mindfulness\u2014coaching benefit program", "a mindfulness coaching benefit program", "the mindfulness coaching benefit program", "a mindfulness coaching benefits program", "mindfulness\u2013coaching\u2013benefit", "mindfulness\u2013coaching\u2013benefits", "mindfulness\u2014coaching\u2014benefit", "mindfulness coaching benefit for team", "mindfulness coaching benefits for team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mindfulness coaching benefit.").must).toEqual(onlySql);
  expect(post("mindfulness  coaching benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
