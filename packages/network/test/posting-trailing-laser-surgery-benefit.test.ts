import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["laser surgery benefit", "laser surgery benefit program", "laser surgery provided benefit", "laser surgery allowance benefit", "laser surgery stipend benefit", "laser surgery coverage benefit", "laser surgery perk benefit program", "laser surgery access benefit program", "laser surgery benefit provided", "employee laser surgery benefit", "laser surgery benefit program provided", "laser surgery benefits", "laser surgery benefit included", "laser surgery benefit package", "includes laser surgery benefit", "free laser surgery benefit", "laser surgery benefit-program", "laser-surgery benefit-program", "laser surgery benefit plan", "laser surgery benefit offered", "laser surgery benefits program", "laser surgery-benefit", "laser-surgery benefit", "laser-surgery-benefit", "laser surgery-benefit program", "laser surgery benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee laser surgery benefits", "laser surgery benefits included", "laser-surgery benefits", "laser surgery benefits plan", "laser surgery benefits offered", "includes laser surgery benefits", "free laser surgery benefits", "a laser surgery benefit", "the laser surgery benefit", "(laser surgery benefit)", "laser surgery benefit?", "laser surgery benefit:", "laser surgery benefits program provided", "laser\u2013surgery benefit", "a laser surgery benefits", "the laser surgery benefits", "free laser surgery benefits program", "includes laser surgery benefit program", "free laser surgery benefit program", "laser surgery benefit available", "laser surgery benefits available", "employee laser surgery benefits program", "our laser surgery benefit", "with laser surgery benefit", "laser surgery\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("laser surgery benefit.").must).toEqual(onlySql);
  expect(post("laser  surgery benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
