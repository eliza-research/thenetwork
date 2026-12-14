import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["remote work allowance benefit", "remote work allowance benefit program", "remote work allowance provided benefit", "remote work allowance allowance benefit", "remote work allowance stipend benefit", "remote work allowance coverage benefit", "remote work allowance benefit provided", "employee remote work allowance benefit", "remote work allowance benefits", "remote work allowance benefit included", "remote-work-allowance benefit", "remote-work-allowance benefit program", "remote work allowance benefit package", "includes remote work allowance benefit", "free remote work allowance benefit", "remote work allowance benefit-program", "remote-work-allowance benefit-program", "remote work allowance-benefit", "remote work-allowance benefit", "remote work-allowance-benefit", "remote-work allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["remote-work allowance-benefit", "remote-work-allowance-benefit", "remote work allowance-benefit program", "remote work allowance benefit plan", "remote work allowance benefit offered", "remote work allowance benefits program", "remote work allowance benefits package", "employee remote work allowance benefits", "remote work allowance benefits included", "remote-work-allowance benefits", "remote work allowance benefits plan", "remote work allowance benefits offered", "includes remote work allowance benefits", "free remote work allowance benefits", "a remote work allowance benefit", "the remote work allowance benefit", "(remote work allowance benefit)", "remote work allowance benefit?", "remote work allowance benefit:", "remote\u2013work allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("remote work allowance benefit.").must).toEqual(onlySql);
  expect(post("remote  work allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
