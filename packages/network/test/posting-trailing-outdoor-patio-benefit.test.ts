import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["outdoor patio benefit", "outdoor patio benefit program", "outdoor patio provided benefit", "outdoor patio allowance benefit", "outdoor patio stipend benefit", "outdoor patio coverage benefit", "outdoor patio perk benefit program", "outdoor patio access benefit program", "outdoor patio benefit provided", "employee outdoor patio benefit", "outdoor patio benefit program provided", "outdoor patio benefits", "outdoor patio benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["outdoor-patio benefit", "outdoor-patio benefit program", "outdoor patio benefit package", "includes outdoor patio benefit", "free outdoor patio benefit", "outdoor patio benefit-program", "outdoor-patio benefit-program", "outdoor patio-benefit", "outdoor-patio-benefit", "outdoor patio-benefit program", "outdoor patio benefit plan", "outdoor patio benefit offered", "outdoor patio benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("outdoor patio benefit.").must).toEqual(onlySql);
  expect(post("outdoor  patio benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
