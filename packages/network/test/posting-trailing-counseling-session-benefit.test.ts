import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["counseling session benefit", "counseling session benefit program", "counseling session provided benefit", "counseling session allowance benefit", "counseling session stipend benefit", "counseling session coverage benefit", "counseling session perk benefit program", "counseling session benefit provided", "employee counseling session benefit", "counseling session benefits", "counseling session benefit included", "counseling-session benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["counseling-session benefit program", "counseling session benefit package", "includes counseling session benefit", "free counseling session benefit", "counseling session benefit-program", "counseling-session benefit-program", "counseling session-benefit", "counseling-session-benefit", "counseling session-benefit program", "counseling session benefit plan", "counseling session benefit offered", "counseling session benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("counseling session benefit.").must).toEqual(onlySql);
  expect(post("counseling  session benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
