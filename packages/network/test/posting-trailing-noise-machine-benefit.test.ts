import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["noise machine benefit", "noise machine benefit program", "noise machine provided benefit", "noise machine allowance benefit", "noise machine stipend benefit", "noise machine coverage benefit", "noise machine perk benefit program", "noise machine access benefit program", "noise machine benefit provided", "employee noise machine benefit", "noise machine benefit program provided", "noise machine benefits", "noise machine benefit included", "noise machine benefit package", "includes noise machine benefit", "free noise machine benefit", "noise machine benefit-program", "noise-machine benefit-program", "noise machine benefit plan", "noise machine benefit offered", "noise machine benefits program", "noise machine-benefit", "noise-machine benefit", "noise-machine-benefit", "noise machine-benefit program", "noise machine benefits package", "employee noise machine benefits", "noise machine benefits included", "noise-machine benefits", "noise machine benefits plan", "noise machine benefits offered", "includes noise machine benefits", "free noise machine benefits", "a noise machine benefit", "the noise machine benefit", "noise-machine benefit program", "noise-machine benefit plan", "noise-machine benefits plan", "noise machine benefit programs", "noise machine benefits programs", "noise machine benefits-program", "noise\u2013machine benefit program", "noise\u2014machine benefit program", "a noise machine benefit program", "the noise machine benefit program", "a noise machine benefits program", "noise\u2013machine\u2013benefit", "noise\u2013machine\u2013benefits", "noise\u2014machine\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(noise machine benefit)", "noise machine benefit?", "noise machine benefit:", "noise machine benefits program provided", "noise\u2013machine benefit", "a noise machine benefits", "the noise machine benefits", "free noise machine benefits program", "includes noise machine benefit program", "free noise machine benefit program", "noise machine benefit available", "noise machine benefits available", "employee noise machine benefits program", "our noise machine benefit", "with noise machine benefit", "noise machine\u2013benefit", "noise machine benefit for employees", "noise machine benefits for employees", "noise machine benefit for all employees", "noise machine benefits for all employees", "noise machine benefit for staff", "noise machine benefits for staff", "noise machine benefit for all staff", "noise machine benefits for all staff", "noise\u2014machine benefit", "noise machine\u2014benefit", "noise\u2014machine benefits", "noise machine\u2014benefits", "noise\u2013machine benefits", "noise machine\u2013benefits", "noise machine-benefits", "noise-machine-benefits", "noise machine-benefits program", "noise-machine benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("noise machine benefit.").must).toEqual(onlySql);
  expect(post("noise  machine benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
