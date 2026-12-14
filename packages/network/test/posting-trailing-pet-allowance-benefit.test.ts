import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pet allowance benefit", "pet allowance benefit program", "pet allowance provided benefit", "pet allowance allowance benefit", "pet allowance stipend benefit", "pet allowance coverage benefit", "pet allowance perk benefit program", "pet allowance access benefit program", "pet allowance benefit provided", "employee pet allowance benefit", "pet allowance benefit program provided", "pet allowance benefits", "pet allowance benefit included", "pet allowance benefit package", "includes pet allowance benefit", "free pet allowance benefit", "pet allowance benefit-program", "pet-allowance benefit-program", "pet allowance benefit plan", "pet allowance benefit offered", "pet allowance benefits program", "pet allowance-benefit", "pet-allowance benefit", "pet-allowance-benefit", "pet allowance-benefit program", "pet allowance benefits package", "employee pet allowance benefits", "pet allowance benefits included", "pet-allowance benefits", "pet allowance benefits plan", "pet allowance benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes pet allowance benefits", "free pet allowance benefits", "a pet allowance benefit", "the pet allowance benefit", "(pet allowance benefit)", "pet allowance benefit?", "pet allowance benefit:", "pet allowance benefits program provided", "pet\u2013allowance benefit", "a pet allowance benefits", "the pet allowance benefits", "free pet allowance benefits program", "includes pet allowance benefit program", "free pet allowance benefit program", "pet allowance benefit available", "pet allowance benefits available", "employee pet allowance benefits program", "our pet allowance benefit", "with pet allowance benefit", "pet allowance\u2013benefit", "pet allowance benefit for employees", "pet allowance benefits for employees", "pet allowance benefit for all employees", "pet allowance benefits for all employees", "pet allowance benefit for staff", "pet allowance benefits for staff", "pet allowance benefit for all staff", "pet allowance benefits for all staff", "pet\u2014allowance benefit", "pet allowance\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pet allowance benefit.").must).toEqual(onlySql);
  expect(post("pet  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
