import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["therapy session benefit", "therapy session benefit program", "therapy session provided benefit", "therapy session allowance benefit", "therapy session stipend benefit", "therapy session coverage benefit", "therapy session perk benefit program", "therapy session access benefit program", "therapy session benefit provided", "employee therapy session benefit", "therapy session benefit program provided", "therapy session benefits", "therapy session benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["therapy-session benefit", "therapy-session benefit program", "therapy session benefit package", "includes therapy session benefit", "free therapy session benefit", "therapy session benefit-program", "therapy-session benefit-program", "therapy session-benefit", "therapy-session-benefit", "therapy session-benefit program", "therapy session benefit plan", "therapy session benefit offered", "therapy session benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("therapy session benefit.").must).toEqual(onlySql);
  expect(post("therapy  session benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
