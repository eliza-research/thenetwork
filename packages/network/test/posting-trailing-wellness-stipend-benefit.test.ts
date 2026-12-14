import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wellness stipend benefit", "wellness stipend benefit program", "wellness stipend provided benefit", "wellness stipend allowance benefit", "wellness stipend stipend benefit", "wellness stipend coverage benefit", "wellness stipend perk benefit program", "wellness stipend access benefit program", "wellness stipend benefit provided", "employee wellness stipend benefit", "wellness stipend benefits", "wellness stipend benefit included", "wellness stipend benefit package", "includes wellness stipend benefit", "free wellness stipend benefit", "wellness stipend benefit-program", "wellness-stipend benefit-program", "wellness stipend benefit plan", "wellness stipend benefit offered", "wellness stipend benefits program", "wellness stipend-benefit", "wellness-stipend benefit", "wellness-stipend-benefit", "wellness stipend-benefit program", "wellness stipend benefits package", "employee wellness stipend benefits", "wellness stipend benefits included", "wellness-stipend benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wellness stipend benefits plan", "wellness stipend benefits offered", "includes wellness stipend benefits", "free wellness stipend benefits", "a wellness stipend benefit", "the wellness stipend benefit", "(wellness stipend benefit)", "wellness stipend benefit?", "wellness stipend benefit:", "wellness\u2013stipend benefit", "a wellness stipend benefits", "the wellness stipend benefits", "free wellness stipend benefits program", "free wellness stipend benefit program", "wellness stipend benefit available", "wellness stipend benefits available", "our wellness stipend benefit", "with wellness stipend benefit", "wellness stipend\u2013benefit", "wellness stipend benefit for employees", "wellness stipend benefits for employees", "wellness stipend benefit for staff", "wellness stipend benefits for staff", "wellness stipend benefit for all staff", "wellness stipend benefits for all staff", "wellness\u2014stipend benefit", "wellness stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wellness stipend benefit.").must).toEqual(onlySql);
  expect(post("wellness  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
