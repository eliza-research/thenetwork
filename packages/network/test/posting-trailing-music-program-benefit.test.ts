import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["music program benefit", "music program benefit program", "music program provided benefit", "music program allowance benefit", "music program stipend benefit", "music program coverage benefit", "music program perk benefit program", "music program access benefit program", "music program benefit provided", "employee music program benefit", "music program benefit program provided", "music program benefits", "music program benefit included", "music program benefit package", "includes music program benefit", "free music program benefit", "music program benefit-program", "music-program benefit-program", "music program benefit plan", "music program benefit offered", "music program benefits program", "music program-benefit", "music-program benefit", "music-program-benefit", "music program-benefit program", "music program benefits package", "employee music program benefits", "music program benefits included", "music-program benefits", "music program benefits plan", "music program benefits offered", "includes music program benefits", "free music program benefits", "a music program benefit", "the music program benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(music program benefit)", "music program benefit?", "music program benefit:", "music program benefits program provided", "music\u2013program benefit", "a music program benefits", "the music program benefits", "free music program benefits program", "includes music program benefit program", "free music program benefit program", "music program benefit available", "music program benefits available", "employee music program benefits program", "our music program benefit", "with music program benefit", "music program\u2013benefit", "music program benefit for employees", "music program benefits for employees", "music program benefit for all employees", "music program benefits for all employees", "music program benefit for staff", "music program benefits for staff", "music program benefit for all staff", "music program benefits for all staff", "music\u2014program benefit", "music program\u2014benefit", "music\u2014program benefits", "music program\u2014benefits", "music\u2013program benefits", "music program\u2013benefits", "music program-benefits", "music-program-benefits", "music program-benefits program", "music-program benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("music program benefit.").must).toEqual(onlySql);
  expect(post("music  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
