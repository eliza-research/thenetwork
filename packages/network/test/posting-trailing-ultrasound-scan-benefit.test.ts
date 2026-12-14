import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ultrasound scan benefit", "ultrasound scan benefit program", "ultrasound scan provided benefit", "ultrasound scan allowance benefit", "ultrasound scan stipend benefit", "ultrasound scan coverage benefit", "ultrasound scan perk benefit program", "ultrasound scan access benefit program", "ultrasound scan benefit provided", "employee ultrasound scan benefit", "ultrasound scan benefit program provided", "ultrasound scan benefits", "ultrasound scan benefit included", "ultrasound scan benefit package", "includes ultrasound scan benefit", "free ultrasound scan benefit", "ultrasound scan benefit-program", "ultrasound-scan benefit-program", "ultrasound scan benefit plan", "ultrasound scan benefit offered", "ultrasound scan benefits program", "ultrasound scan-benefit", "ultrasound-scan benefit", "ultrasound-scan-benefit", "ultrasound scan-benefit program", "ultrasound scan benefits package", "employee ultrasound scan benefits", "ultrasound scan benefits included", "ultrasound-scan benefits", "ultrasound scan benefits plan", "ultrasound scan benefits offered", "includes ultrasound scan benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free ultrasound scan benefits", "a ultrasound scan benefit", "the ultrasound scan benefit", "(ultrasound scan benefit)", "ultrasound scan benefit?", "ultrasound scan benefit:", "ultrasound\u2013scan benefit", "a ultrasound scan benefits", "the ultrasound scan benefits", "free ultrasound scan benefits program", "includes ultrasound scan benefit program", "free ultrasound scan benefit program", "ultrasound scan benefit available", "ultrasound scan benefits available", "our ultrasound scan benefit", "with ultrasound scan benefit", "ultrasound scan\u2013benefit", "ultrasound scan benefit for employees", "ultrasound scan benefits for employees", "ultrasound scan benefit for staff", "ultrasound scan benefits for staff", "ultrasound scan benefit for all staff", "ultrasound scan benefits for all staff", "ultrasound\u2014scan benefit", "ultrasound scan\u2014benefit", "ultrasound\u2014scan benefits", "ultrasound scan\u2014benefits", "ultrasound\u2013scan benefits", "ultrasound scan\u2013benefits", "ultrasound scan-benefits", "ultrasound-scan-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ultrasound scan benefit.").must).toEqual(onlySql);
  expect(post("ultrasound  scan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
