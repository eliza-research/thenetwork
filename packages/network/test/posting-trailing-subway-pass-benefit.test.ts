import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["subway pass benefit", "subway pass benefit program", "subway pass provided benefit", "subway pass allowance benefit", "subway pass stipend benefit", "subway pass coverage benefit", "subway pass perk benefit program", "subway pass access benefit program", "subway pass benefit provided", "employee subway pass benefit", "subway pass benefit program provided", "subway pass benefits", "subway pass benefit included", "subway pass benefit package", "includes subway pass benefit", "free subway pass benefit", "subway pass benefit-program", "subway-pass benefit-program", "subway pass benefit plan", "subway pass benefit offered", "subway pass benefits program", "subway pass-benefit", "subway-pass benefit", "subway-pass-benefit", "subway pass-benefit program", "subway pass benefits package", "employee subway pass benefits", "subway pass benefits included", "subway-pass benefits", "subway pass benefits plan", "subway pass benefits offered", "includes subway pass benefits", "free subway pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a subway pass benefit", "the subway pass benefit", "(subway pass benefit)", "subway pass benefit?", "subway pass benefit:", "subway pass benefits program provided", "subway\u2013pass benefit", "a subway pass benefits", "the subway pass benefits", "free subway pass benefits program", "includes subway pass benefit program", "free subway pass benefit program", "subway pass benefit available", "subway pass benefits available", "employee subway pass benefits program", "our subway pass benefit", "with subway pass benefit", "subway pass\u2013benefit", "subway pass benefit for employees", "subway pass benefits for employees", "subway pass benefit for all employees", "subway pass benefits for all employees", "subway pass benefit for staff", "subway pass benefits for staff", "subway pass benefit for all staff", "subway pass benefits for all staff", "subway\u2014pass benefit", "subway pass\u2014benefit", "subway\u2014pass benefits", "subway pass\u2014benefits", "subway\u2013pass benefits", "subway pass\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("subway pass benefit.").must).toEqual(onlySql);
  expect(post("subway  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
