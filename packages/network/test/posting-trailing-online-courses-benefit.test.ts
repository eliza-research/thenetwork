import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["online courses benefit", "online courses benefit program", "online courses provided benefit", "online courses allowance benefit", "online courses stipend benefit", "online courses coverage benefit", "online courses perk benefit program", "online courses access benefit program", "online courses benefit provided", "employee online courses benefit", "online courses benefit program provided", "online courses benefits", "online courses benefit included", "online courses benefit package", "includes online courses benefit", "free online courses benefit", "online courses benefit-program", "online-courses benefit-program", "online courses benefit plan", "online courses benefit offered", "online courses benefits program", "online courses-benefit", "online-courses benefit", "online-courses-benefit", "online courses-benefit program", "online courses benefits package", "employee online courses benefits", "online courses benefits included", "online-courses benefits", "online courses benefits plan", "online courses benefits offered", "includes online courses benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free online courses benefits", "a online courses benefit", "the online courses benefit", "(online courses benefit)", "online courses benefit?", "online courses benefit:", "online courses benefits program provided", "online\u2013courses benefit", "a online courses benefits", "the online courses benefits", "free online courses benefits program", "includes online courses benefit program", "free online courses benefit program", "online courses benefit available", "online courses benefits available", "employee online courses benefits program", "our online courses benefit", "with online courses benefit", "online courses\u2013benefit", "online courses benefit for employees", "online courses benefits for employees", "online courses benefit for all employees", "online courses benefit for staff", "online courses benefits for staff", "online courses benefit for all staff", "online courses benefits for all staff", "online\u2014courses benefit", "online courses\u2014benefit", "online\u2014courses benefits", "online courses\u2014benefits", "online\u2013courses benefits", "online courses\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("online courses benefit.").must).toEqual(onlySql);
  expect(post("online  courses benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
