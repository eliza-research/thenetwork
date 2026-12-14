import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["swimming pool benefit", "swimming pool benefit program", "swimming pool provided benefit", "swimming pool allowance benefit", "swimming pool stipend benefit", "swimming pool coverage benefit", "swimming pool perk benefit program", "swimming pool access benefit program", "swimming pool benefit provided", "employee swimming pool benefit", "swimming pool benefit program provided", "swimming pool benefits", "swimming pool benefit included", "swimming pool benefit package", "includes swimming pool benefit", "free swimming pool benefit", "swimming pool benefit-program", "swimming-pool benefit-program", "swimming pool benefit plan", "swimming pool benefit offered", "swimming pool benefits program", "swimming pool-benefit", "swimming-pool benefit", "swimming-pool-benefit", "swimming pool-benefit program", "swimming pool benefits package", "employee swimming pool benefits", "swimming pool benefits included", "swimming-pool benefits", "swimming pool benefits plan", "swimming pool benefits offered", "includes swimming pool benefits", "free swimming pool benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a swimming pool benefit", "the swimming pool benefit", "(swimming pool benefit)", "swimming pool benefit?", "swimming pool benefit:", "swimming pool benefits program provided", "swimming\u2013pool benefit", "a swimming pool benefits", "the swimming pool benefits", "free swimming pool benefits program", "includes swimming pool benefit program", "free swimming pool benefit program", "swimming pool benefit available", "swimming pool benefits available", "employee swimming pool benefits program", "our swimming pool benefit", "with swimming pool benefit", "swimming pool\u2013benefit", "swimming pool benefit for employees", "swimming pool benefits for employees", "swimming pool benefit for all employees", "swimming pool benefits for all employees", "swimming pool benefit for staff", "swimming pool benefits for staff", "swimming pool benefit for all staff", "swimming pool benefits for all staff", "swimming\u2014pool benefit", "swimming pool\u2014benefit", "swimming\u2014pool benefits", "swimming pool\u2014benefits", "swimming\u2013pool benefits", "swimming pool\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("swimming pool benefit.").must).toEqual(onlySql);
  expect(post("swimming  pool benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
