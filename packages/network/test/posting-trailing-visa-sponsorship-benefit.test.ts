import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["visa sponsorship benefit", "visa sponsorship benefit program", "visa sponsorship provided benefit", "visa sponsorship allowance benefit", "visa sponsorship stipend benefit", "visa sponsorship coverage benefit", "visa sponsorship perk benefit program", "visa sponsorship access benefit program", "visa sponsorship benefit provided", "employee visa sponsorship benefit", "visa sponsorship benefits", "visa sponsorship benefit included", "visa sponsorship benefit package", "includes visa sponsorship benefit", "free visa sponsorship benefit", "visa sponsorship benefit-program", "visa-sponsorship benefit-program", "visa sponsorship benefit plan", "visa sponsorship benefit offered", "visa sponsorship benefits program", "visa sponsorship-benefit", "visa-sponsorship benefit", "visa-sponsorship-benefit", "visa sponsorship-benefit program", "visa sponsorship benefits package", "employee visa sponsorship benefits", "visa sponsorship benefits included", "visa-sponsorship benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["visa sponsorship benefits plan", "visa sponsorship benefits offered", "includes visa sponsorship benefits", "free visa sponsorship benefits", "a visa sponsorship benefit", "the visa sponsorship benefit", "(visa sponsorship benefit)", "visa sponsorship benefit?", "visa sponsorship benefit:", "visa\u2013sponsorship benefit", "a visa sponsorship benefits", "the visa sponsorship benefits", "free visa sponsorship benefits program", "free visa sponsorship benefit program", "visa sponsorship benefit available", "visa sponsorship benefits available", "our visa sponsorship benefit", "with visa sponsorship benefit", "visa sponsorship\u2013benefit", "visa sponsorship benefit for employees", "visa sponsorship benefits for employees", "visa sponsorship benefit for staff", "visa sponsorship benefits for staff", "visa sponsorship benefit for all staff", "visa sponsorship benefits for all staff", "visa\u2014sponsorship benefit", "visa sponsorship\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("visa sponsorship benefit.").must).toEqual(onlySql);
  expect(post("visa  sponsorship benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("legal research").must).toEqual([...onlySql, { skill: "legal_research", level: 2 }]);
  expect(post("document preparation").must).toEqual([...onlySql, { skill: "document_preparation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
