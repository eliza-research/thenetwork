import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["first aid benefit", "first aid benefit program", "first aid provided benefit", "first aid allowance benefit", "first aid stipend benefit", "first aid coverage benefit", "first aid perk benefit program", "first aid access benefit program", "first aid benefit provided", "employee first aid benefit", "first aid benefit program provided", "first aid benefits", "first aid benefit included", "first aid benefit package", "includes first aid benefit", "free first aid benefit", "first aid benefit-program", "first-aid benefit-program", "first aid benefit plan", "first aid benefit offered", "first aid benefits program", "first aid-benefit", "first-aid benefit", "first-aid-benefit", "first aid-benefit program", "first aid benefits package", "employee first aid benefits", "first aid benefits included", "first-aid benefits", "first aid benefits plan", "first aid benefits offered", "includes first aid benefits", "free first aid benefits", "a first aid benefit", "the first aid benefit", "(first aid benefit)", "first aid benefit?", "first aid benefit:", "first aid benefits program provided", "first\u2013aid benefit", "a first aid benefits", "the first aid benefits", "free first aid benefits program", "includes first aid benefit program", "free first aid benefit program", "first aid benefit available", "first aid benefits available", "employee first aid benefits program", "our first aid benefit", "with first aid benefit", "first aid\u2013benefit", "first aid benefit for employees", "first aid benefits for employees", "first aid benefit for all employees", "first aid benefits for all employees", "first aid benefit for staff", "first aid benefits for staff", "first aid benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["first aid benefits for all staff", "first\u2014aid benefit", "first aid\u2014benefit", "first\u2014aid benefits", "first aid\u2014benefits", "first\u2013aid benefits", "first aid\u2013benefits", "first aid-benefits", "first-aid-benefits", "first aid-benefits program", "first-aid benefits program", "first-aid benefit program", "first-aid benefit plan", "first-aid benefits plan", "first aid benefit programs", "first aid benefits programs", "first aid benefits-program", "first\u2013aid benefit program", "first\u2014aid benefit program", "a first aid benefit program", "the first aid benefit program", "a first aid benefits program", "first\u2013aid\u2013benefit", "first\u2013aid\u2013benefits", "first\u2014aid\u2014benefit", "first aid benefit for team", "first aid benefits for team", "first aid benefit for the team", "first aid benefits for the team", "including first aid benefit", "including first aid benefits", "includes a first aid benefit", "includes the first aid benefit", "including a first aid benefit", "including the first aid benefit", "your first aid benefit", "first aid benefit packages", "first aid benefit plans", "first aid benefits packages", "first aid benefits plans", "first aid benefit for everyone", "first aid benefits for everyone", "first aid benefit for members", "first aid benefit for workers", "first\u2014aid\u2014benefits", "first aid benefit for team members", "first aid benefits for team members", "first aid benefit for the team members", "first aid benefits for the team members", "first aid benefit for all team members", "first aid benefit for colleagues", "first aid benefits for colleagues", "first aid benefit for teammates", "first aid benefits for teammates", "first aid benefits for workers", "first aid benefit for all workers", "first aid benefit for personnel", "first aid benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("first aid benefit.").must).toEqual(onlySql);
  expect(post("first  aid benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
