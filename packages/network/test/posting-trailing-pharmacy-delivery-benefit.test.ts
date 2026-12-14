import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pharmacy delivery benefit", "pharmacy delivery benefit program", "pharmacy delivery provided benefit", "pharmacy delivery allowance benefit", "pharmacy delivery stipend benefit", "pharmacy delivery coverage benefit", "pharmacy delivery perk benefit program", "pharmacy delivery access benefit program", "pharmacy delivery benefit provided", "employee pharmacy delivery benefit", "pharmacy delivery benefits", "pharmacy delivery benefit included", "pharmacy-delivery benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pharmacy-delivery benefit program", "pharmacy delivery benefit package", "includes pharmacy delivery benefit", "free pharmacy delivery benefit", "pharmacy delivery benefit-program", "pharmacy-delivery benefit-program", "pharmacy delivery-benefit", "pharmacy-delivery-benefit", "pharmacy delivery-benefit program", "pharmacy delivery benefit plan", "pharmacy delivery benefit offered", "pharmacy delivery benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pharmacy delivery benefit.").must).toEqual(onlySql);
  expect(post("pharmacy  delivery benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
