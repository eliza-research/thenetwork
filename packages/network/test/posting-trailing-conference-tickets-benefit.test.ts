import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["conference tickets benefit", "conference tickets benefit program", "conference tickets provided benefit", "conference tickets allowance benefit", "conference tickets stipend benefit", "conference tickets coverage benefit", "conference tickets perk benefit program", "conference tickets benefit provided", "employee conference tickets benefit", "conference tickets benefits", "conference tickets benefit included", "conference tickets benefit package", "includes conference tickets benefit", "free conference tickets benefit", "conference tickets benefit-program", "conference-tickets benefit-program", "conference tickets benefit plan", "conference tickets benefit offered", "conference tickets benefits program", "conference tickets-benefit", "conference-tickets benefit", "conference-tickets-benefit", "conference tickets-benefit program", "conference tickets benefits package", "employee conference tickets benefits", "conference tickets benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["conference-tickets benefits", "conference tickets benefits plan", "conference tickets benefits offered", "includes conference tickets benefits", "free conference tickets benefits", "a conference tickets benefit", "the conference tickets benefit", "(conference tickets benefit)", "conference tickets benefit?", "conference tickets benefit:", "conference\u2013tickets benefit", "a conference tickets benefits", "the conference tickets benefits", "free conference tickets benefits program", "free conference tickets benefit program", "conference tickets benefit available", "conference tickets benefits available", "our conference tickets benefit", "with conference tickets benefit", "conference tickets\u2013benefit", "conference tickets benefit for employees", "conference tickets benefit for staff", "conference tickets benefits for staff", "conference tickets benefit for all staff", "conference\u2014tickets benefit", "conference tickets\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("conference tickets benefit.").must).toEqual(onlySql);
  expect(post("conference  tickets benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
