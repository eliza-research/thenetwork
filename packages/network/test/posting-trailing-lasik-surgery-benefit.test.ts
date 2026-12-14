import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lasik surgery benefit", "lasik surgery benefit program", "lasik surgery provided benefit", "lasik surgery allowance benefit", "lasik surgery stipend benefit", "lasik surgery coverage benefit", "lasik surgery perk benefit program", "lasik surgery access benefit program", "lasik surgery benefit provided", "employee lasik surgery benefit", "lasik surgery benefit program provided", "lasik surgery benefits", "lasik surgery benefit included", "lasik surgery benefit package", "includes lasik surgery benefit", "free lasik surgery benefit", "lasik surgery benefit-program", "lasik-surgery benefit-program", "lasik surgery benefit plan", "lasik surgery benefit offered", "lasik surgery benefits program", "lasik surgery-benefit", "lasik-surgery benefit", "lasik-surgery-benefit", "lasik surgery-benefit program", "lasik surgery benefits package", "employee lasik surgery benefits", "lasik surgery benefits included", "lasik-surgery benefits", "lasik surgery benefits plan", "lasik surgery benefits offered", "includes lasik surgery benefits", "free lasik surgery benefits", "a lasik surgery benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the lasik surgery benefit", "(lasik surgery benefit)", "lasik surgery benefit?", "lasik surgery benefit:", "lasik surgery benefits program provided", "lasik\u2013surgery benefit", "a lasik surgery benefits", "the lasik surgery benefits", "free lasik surgery benefits program", "includes lasik surgery benefit program", "free lasik surgery benefit program", "lasik surgery benefit available", "lasik surgery benefits available", "employee lasik surgery benefits program", "our lasik surgery benefit", "with lasik surgery benefit", "lasik surgery\u2013benefit", "lasik surgery benefit for employees", "lasik surgery benefits for employees", "lasik surgery benefit for all employees", "lasik surgery benefits for all employees", "lasik surgery benefit for staff", "lasik surgery benefits for staff", "lasik surgery benefit for all staff", "lasik surgery benefits for all staff", "lasik\u2014surgery benefit", "lasik surgery\u2014benefit", "lasik\u2014surgery benefits", "lasik surgery\u2014benefits", "lasik\u2013surgery benefits", "lasik surgery\u2013benefits", "lasik surgery-benefits", "lasik-surgery-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lasik surgery benefit.").must).toEqual(onlySql);
  expect(post("lasik  surgery benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
