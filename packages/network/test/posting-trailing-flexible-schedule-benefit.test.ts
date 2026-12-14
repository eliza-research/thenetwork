import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flexible schedule benefit", "flexible schedule benefit program", "flexible schedule provided benefit", "flexible schedule allowance benefit", "flexible schedule stipend benefit", "flexible schedule coverage benefit", "flexible schedule perk benefit program", "flexible schedule access benefit program", "flexible schedule benefit provided", "employee flexible schedule benefit", "flexible schedule benefits", "flexible schedule benefit included", "flexible schedule benefit package", "includes flexible schedule benefit", "free flexible schedule benefit", "flexible schedule benefit-program", "flexible-schedule benefit-program", "flexible schedule benefit plan", "flexible schedule benefit offered", "flexible schedule benefits program", "flexible schedule-benefit", "flexible-schedule benefit", "flexible-schedule-benefit", "flexible schedule-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["flexible schedule benefits package", "employee flexible schedule benefits", "flexible schedule benefits included", "flexible-schedule benefits", "flexible schedule benefits plan", "flexible schedule benefits offered", "includes flexible schedule benefits", "free flexible schedule benefits", "a flexible schedule benefit", "the flexible schedule benefit", "(flexible schedule benefit)", "flexible schedule benefit?", "flexible schedule benefit:", "flexible\u2013schedule benefit", "a flexible schedule benefits", "the flexible schedule benefits", "free flexible schedule benefits program", "free flexible schedule benefit program", "flexible schedule benefit available", "flexible schedule benefits available", "our flexible schedule benefit", "with flexible schedule benefit", "flexible schedule\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("flexible schedule benefit.").must).toEqual(onlySql);
  expect(post("flexible  schedule benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
