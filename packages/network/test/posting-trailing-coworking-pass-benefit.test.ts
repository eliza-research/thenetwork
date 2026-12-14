import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coworking pass benefit", "coworking pass benefit program", "coworking pass provided benefit", "coworking pass allowance benefit", "coworking pass stipend benefit", "coworking pass coverage benefit", "coworking pass perk benefit program", "coworking pass access benefit program", "coworking pass benefit provided", "employee coworking pass benefit", "coworking pass benefit program provided", "coworking pass benefits", "coworking pass benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coworking-pass benefit", "coworking-pass benefit program", "coworking pass benefit package", "includes coworking pass benefit", "free coworking pass benefit", "coworking pass benefit-program", "coworking-pass benefit-program", "coworking pass-benefit", "coworking-pass-benefit", "coworking pass-benefit program", "coworking pass benefit plan", "coworking pass benefit offered", "coworking pass benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coworking pass benefit.").must).toEqual(onlySql);
  expect(post("coworking  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
