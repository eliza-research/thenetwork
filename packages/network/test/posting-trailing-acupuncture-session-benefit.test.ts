import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["acupuncture session benefit", "acupuncture session benefit program", "acupuncture session provided benefit", "acupuncture session allowance benefit", "acupuncture session stipend benefit", "acupuncture session coverage benefit", "acupuncture session perk benefit program", "acupuncture session benefit provided", "employee acupuncture session benefit", "acupuncture session benefits", "acupuncture session benefit included", "acupuncture session benefit package", "includes acupuncture session benefit", "free acupuncture session benefit", "acupuncture session benefit-program", "acupuncture-session benefit-program", "acupuncture session benefit plan", "acupuncture session benefit offered", "acupuncture session benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["acupuncture session-benefit", "acupuncture-session benefit", "acupuncture-session-benefit", "acupuncture session-benefit program", "acupuncture session benefits package", "employee acupuncture session benefits", "acupuncture session benefits included", "acupuncture-session benefits", "acupuncture session benefits plan", "acupuncture session benefits offered", "includes acupuncture session benefits", "free acupuncture session benefits", "a acupuncture session benefit", "the acupuncture session benefit", "(acupuncture session benefit)", "acupuncture session benefit?", "acupuncture session benefit:", "acupuncture\u2013session benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("acupuncture session benefit.").must).toEqual(onlySql);
  expect(post("acupuncture  session benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
