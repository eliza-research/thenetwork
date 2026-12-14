import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["counseling sessions benefit", "counseling sessions benefit program", "counseling sessions provided benefit", "counseling sessions allowance benefit", "counseling sessions stipend benefit", "counseling sessions coverage benefit", "counseling sessions perk benefit program", "counseling sessions benefit provided", "employee counseling sessions benefit", "counseling sessions benefits", "counseling sessions benefit included", "counseling sessions benefit package", "includes counseling sessions benefit", "free counseling sessions benefit", "counseling sessions benefit-program", "counseling-sessions benefit-program", "counseling sessions benefit plan", "counseling sessions benefit offered", "counseling sessions benefits program", "counseling sessions-benefit", "counseling-sessions benefit", "counseling-sessions-benefit", "counseling sessions-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["counseling sessions benefits package", "employee counseling sessions benefits", "counseling sessions benefits included", "counseling-sessions benefits", "counseling sessions benefits plan", "counseling sessions benefits offered", "includes counseling sessions benefits", "free counseling sessions benefits", "a counseling sessions benefit", "the counseling sessions benefit", "(counseling sessions benefit)", "counseling sessions benefit?", "counseling sessions benefit:", "counseling\u2013sessions benefit", "a counseling sessions benefits", "the counseling sessions benefits", "free counseling sessions benefit program", "counseling sessions benefit available", "counseling sessions benefits available", "our counseling sessions benefit", "with counseling sessions benefit", "counseling sessions\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("counseling sessions benefit.").must).toEqual(onlySql);
  expect(post("counseling  sessions benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
