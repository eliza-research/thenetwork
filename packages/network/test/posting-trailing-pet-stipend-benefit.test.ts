import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pet stipend benefit", "pet stipend benefit program", "pet stipend provided benefit", "pet stipend allowance benefit", "pet stipend stipend benefit", "pet stipend coverage benefit", "pet stipend perk benefit program", "pet stipend access benefit program", "pet stipend benefit provided", "employee pet stipend benefit", "pet stipend benefit program provided", "pet stipend benefits", "pet stipend benefit included", "pet stipend benefit package", "includes pet stipend benefit", "free pet stipend benefit", "pet stipend benefit-program", "pet-stipend benefit-program", "pet stipend benefit plan", "pet stipend benefit offered", "pet stipend benefits program", "pet stipend-benefit", "pet-stipend benefit", "pet-stipend-benefit", "pet stipend-benefit program", "pet stipend benefits package", "employee pet stipend benefits", "pet stipend benefits included", "pet-stipend benefits", "pet stipend benefits plan", "pet stipend benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes pet stipend benefits", "free pet stipend benefits", "a pet stipend benefit", "the pet stipend benefit", "(pet stipend benefit)", "pet stipend benefit?", "pet stipend benefit:", "pet stipend benefits program provided", "pet\u2013stipend benefit", "a pet stipend benefits", "the pet stipend benefits", "free pet stipend benefits program", "includes pet stipend benefit program", "free pet stipend benefit program", "pet stipend benefit available", "pet stipend benefits available", "employee pet stipend benefits program", "our pet stipend benefit", "with pet stipend benefit", "pet stipend\u2013benefit", "pet stipend benefit for employees", "pet stipend benefits for employees", "pet stipend benefit for all employees", "pet stipend benefits for all employees", "pet stipend benefit for staff", "pet stipend benefits for staff", "pet stipend benefit for all staff", "pet stipend benefits for all staff", "pet\u2014stipend benefit", "pet stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pet stipend benefit.").must).toEqual(onlySql);
  expect(post("pet  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
