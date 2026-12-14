import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["martial arts benefit", "martial arts benefit program", "martial arts provided benefit", "martial arts allowance benefit", "martial arts stipend benefit", "martial arts coverage benefit", "martial arts perk benefit program", "martial arts access benefit program", "martial arts benefit provided", "employee martial arts benefit", "martial arts benefit program provided", "martial arts benefits", "martial arts benefit included", "martial arts benefit package", "includes martial arts benefit", "free martial arts benefit", "martial arts benefit-program", "martial-arts benefit-program", "martial arts benefit plan", "martial arts benefit offered", "martial arts benefits program", "martial arts-benefit", "martial-arts benefit", "martial-arts-benefit", "martial arts-benefit program", "martial arts benefits package", "employee martial arts benefits", "martial arts benefits included", "martial-arts benefits", "martial arts benefits plan", "martial arts benefits offered", "includes martial arts benefits", "free martial arts benefits", "a martial arts benefit", "the martial arts benefit", "(martial arts benefit)", "martial arts benefit?", "martial arts benefit:", "martial arts benefits program provided", "martial\u2013arts benefit", "a martial arts benefits", "the martial arts benefits", "free martial arts benefits program", "includes martial arts benefit program", "including martial arts benefit", "including martial arts benefits", "includes a martial arts benefit", "includes the martial arts benefit", "including a martial arts benefit", "including the martial arts benefit", "your martial arts benefit", "martial arts benefit packages", "martial arts benefit plans", "martial arts benefits packages", "martial arts benefits plans", "martial arts benefit for everyone", "martial arts benefits for everyone", "martial arts benefit for members", "martial arts benefit for workers", "martial\u2014arts\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free martial arts benefit program", "martial arts benefit available", "martial arts benefits available", "employee martial arts benefits program", "our martial arts benefit", "with martial arts benefit", "martial arts\u2013benefit", "martial arts benefit for employees", "martial arts benefits for employees", "martial arts benefit for all employees", "martial arts benefits for all employees", "martial arts benefit for staff", "martial arts benefits for staff", "martial arts benefit for all staff", "martial arts benefits for all staff", "martial\u2014arts benefit", "martial arts\u2014benefit", "martial\u2014arts benefits", "martial arts\u2014benefits", "martial\u2013arts benefits", "martial arts\u2013benefits", "martial arts-benefits", "martial-arts-benefits", "martial arts-benefits program", "martial-arts benefits program", "martial-arts benefit program", "martial-arts benefit plan", "martial-arts benefits plan", "martial arts benefit programs", "martial arts benefits programs", "martial arts benefits-program", "martial\u2013arts benefit program", "martial\u2014arts benefit program", "a martial arts benefit program", "the martial arts benefit program", "a martial arts benefits program", "martial\u2013arts\u2013benefit", "martial\u2013arts\u2013benefits", "martial\u2014arts\u2014benefit", "martial arts benefit for team", "martial arts benefits for team", "martial arts benefit for the team", "martial arts benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("martial arts benefit.").must).toEqual(onlySql);
  expect(post("martial  arts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
