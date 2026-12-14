import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ivf treatment benefit", "ivf treatment benefit program", "ivf treatment provided benefit", "ivf treatment allowance benefit", "ivf treatment stipend benefit", "ivf treatment coverage benefit", "ivf treatment perk benefit program", "ivf treatment access benefit program", "ivf treatment benefit provided", "employee ivf treatment benefit", "ivf treatment benefit program provided", "ivf treatment benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["ivf treatment benefit included", "ivf-treatment benefit", "ivf-treatment benefit program", "ivf treatment benefit package", "includes ivf treatment benefit", "free ivf treatment benefit", "ivf treatment benefit-program", "ivf-treatment benefit-program", "ivf treatment-benefit", "ivf-treatment-benefit", "ivf treatment-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ivf treatment benefit.").must).toEqual(onlySql);
  expect(post("ivf  treatment benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
