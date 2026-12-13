import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["reference check required", "credit check required", "references checked", "fingerprinting required", "fingerprint clearance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["immunization required", "vaccination required", "proof of vaccination", "tb test required", "physical exam required", "background screening"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("credit analysis").must).toEqual([...onlySql, { skill: "credit_analysis", level: 2 }]);
  expect(post("vaccination administration").must).toEqual([...onlySql, { skill: "vaccination_administration", level: 2 }]);
  expect(post("fingerprint analysis").must).toEqual([...onlySql, { skill: "fingerprint_analysis", level: 2 }]);
  expect(post("background screening software").must).toEqual([...onlySql, { skill: "background_screening_software", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
