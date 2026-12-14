import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dental implants benefit", "dental implants benefit program", "dental implants provided benefit", "dental implants allowance benefit", "dental implants stipend benefit", "dental implants coverage benefit", "dental implants perk benefit program", "dental implants access benefit program", "dental implants benefit provided", "employee dental implants benefit", "dental implants benefit program provided", "dental implants benefits", "dental implants benefit included", "dental implants benefit package", "includes dental implants benefit", "free dental implants benefit", "dental implants benefit-program", "dental-implants benefit-program", "dental implants benefit plan", "dental implants benefit offered", "dental implants benefits program", "dental implants-benefit", "dental-implants benefit", "dental-implants-benefit", "dental implants-benefit program", "dental implants benefits package", "employee dental implants benefits", "dental implants benefits included", "dental-implants benefits", "dental implants benefits plan", "dental implants benefits offered", "includes dental implants benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free dental implants benefits", "a dental implants benefit", "the dental implants benefit", "(dental implants benefit)", "dental implants benefit?", "dental implants benefit:", "dental\u2013implants benefit", "a dental implants benefits", "the dental implants benefits", "free dental implants benefits program", "includes dental implants benefit program", "free dental implants benefit program", "dental implants benefit available", "dental implants benefits available", "our dental implants benefit", "with dental implants benefit", "dental implants\u2013benefit", "dental implants benefit for employees", "dental implants benefits for employees", "dental implants benefit for staff", "dental implants benefits for staff", "dental implants benefit for all staff", "dental implants benefits for all staff", "dental\u2014implants benefit", "dental implants\u2014benefit", "dental\u2014implants benefits", "dental implants\u2014benefits", "dental\u2013implants benefits", "dental implants\u2013benefits", "dental implants-benefits", "dental-implants-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dental implants benefit.").must).toEqual(onlySql);
  expect(post("dental  implants benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
