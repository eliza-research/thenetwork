import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["conference ticket benefit", "conference ticket benefit program", "conference ticket provided benefit", "conference ticket allowance benefit", "conference ticket stipend benefit", "conference ticket coverage benefit", "conference ticket perk benefit program", "conference ticket access benefit program", "conference ticket benefit provided", "employee conference ticket benefit", "conference ticket benefits", "conference ticket benefit included", "conference-ticket benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["conference-ticket benefit program", "conference ticket benefit package", "includes conference ticket benefit", "free conference ticket benefit", "conference ticket benefit-program", "conference-ticket benefit-program", "conference ticket-benefit", "conference-ticket-benefit", "conference ticket-benefit program", "conference ticket benefit plan", "conference ticket benefit offered", "conference ticket benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("conference ticket benefit.").must).toEqual(onlySql);
  expect(post("conference  ticket benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
