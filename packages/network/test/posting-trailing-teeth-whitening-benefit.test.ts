import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["teeth whitening benefit", "teeth whitening benefit program", "teeth whitening provided benefit", "teeth whitening allowance benefit", "teeth whitening stipend benefit", "teeth whitening coverage benefit", "teeth whitening perk benefit program", "teeth whitening access benefit program", "teeth whitening benefit provided", "employee teeth whitening benefit", "teeth whitening benefit program provided", "teeth whitening benefits", "teeth whitening benefit included", "teeth whitening benefit package", "includes teeth whitening benefit", "free teeth whitening benefit", "teeth whitening benefit-program", "teeth-whitening benefit-program", "teeth whitening benefit plan", "teeth whitening benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["teeth whitening benefits program", "teeth whitening-benefit", "teeth-whitening benefit", "teeth-whitening-benefit", "teeth whitening-benefit program", "teeth whitening benefits package", "employee teeth whitening benefits", "teeth whitening benefits included", "teeth-whitening benefits", "teeth whitening benefits plan", "teeth whitening benefits offered", "includes teeth whitening benefits", "free teeth whitening benefits", "a teeth whitening benefit", "the teeth whitening benefit", "(teeth whitening benefit)", "teeth whitening benefit?", "teeth whitening benefit:", "teeth\u2013whitening benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("teeth whitening benefit.").must).toEqual(onlySql);
  expect(post("teeth  whitening benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
