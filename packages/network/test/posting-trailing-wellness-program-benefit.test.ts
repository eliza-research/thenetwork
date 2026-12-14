import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wellness program benefit", "wellness program benefit program", "wellness program provided benefit", "wellness program allowance benefit", "wellness program stipend benefit", "wellness program coverage benefit", "wellness program perk benefit program", "wellness program access benefit program", "wellness program benefit provided", "employee wellness program benefit", "wellness program benefits", "wellness program benefit included", "wellness program benefit package", "includes wellness program benefit", "free wellness program benefit", "wellness program benefit-program", "wellness-program benefit-program", "wellness program benefit plan", "wellness program benefit offered", "wellness program benefits program", "wellness program-benefit", "wellness-program benefit", "wellness-program-benefit", "wellness program-benefit program", "wellness program benefits package", "employee wellness program benefits", "wellness program benefits included", "wellness-program benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wellness program benefits plan", "wellness program benefits offered", "includes wellness program benefits", "free wellness program benefits", "a wellness program benefit", "the wellness program benefit", "(wellness program benefit)", "wellness program benefit?", "wellness program benefit:", "wellness\u2013program benefit", "a wellness program benefits", "the wellness program benefits", "free wellness program benefits program", "free wellness program benefit program", "wellness program benefit available", "wellness program benefits available", "our wellness program benefit", "with wellness program benefit", "wellness program\u2013benefit", "wellness program benefit for employees", "wellness program benefits for employees", "wellness program benefit for staff", "wellness program benefits for staff", "wellness program benefit for all staff", "wellness program benefits for all staff", "wellness\u2014program benefit", "wellness program\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wellness program benefit.").must).toEqual(onlySql);
  expect(post("wellness  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
