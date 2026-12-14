import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["contact lenses benefit", "contact lenses benefit program", "contact lenses provided benefit", "contact lenses allowance benefit", "contact lenses stipend benefit", "contact lenses coverage benefit", "contact lenses perk benefit program", "contact lenses access benefit program", "contact lenses benefit provided", "employee contact lenses benefit", "contact lenses benefit program provided", "contact lenses benefits", "contact lenses benefit included", "contact lenses benefit package", "includes contact lenses benefit", "free contact lenses benefit", "contact lenses benefit-program", "contact-lenses benefit-program", "contact lenses benefit plan", "contact lenses benefit offered", "contact lenses benefits program", "contact lenses-benefit", "contact-lenses benefit", "contact-lenses-benefit", "contact lenses-benefit program", "contact lenses benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee contact lenses benefits", "contact lenses benefits included", "contact-lenses benefits", "contact lenses benefits plan", "contact lenses benefits offered", "includes contact lenses benefits", "free contact lenses benefits", "a contact lenses benefit", "the contact lenses benefit", "(contact lenses benefit)", "contact lenses benefit?", "contact lenses benefit:", "contact lenses benefits program provided", "contact\u2013lenses benefit", "a contact lenses benefits", "the contact lenses benefits", "free contact lenses benefits program", "includes contact lenses benefit program", "free contact lenses benefit program", "contact lenses benefit available", "contact lenses benefits available", "employee contact lenses benefits program", "our contact lenses benefit", "with contact lenses benefit", "contact lenses\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("contact lenses benefit.").must).toEqual(onlySql);
  expect(post("contact  lenses benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
