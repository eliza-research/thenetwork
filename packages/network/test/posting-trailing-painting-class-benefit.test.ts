import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["painting class benefit", "painting class benefit program", "painting class provided benefit", "painting class allowance benefit", "painting class stipend benefit", "painting class coverage benefit", "painting class perk benefit program", "painting class access benefit program", "painting class benefit provided", "employee painting class benefit", "painting class benefit program provided", "painting class benefits", "painting class benefit included", "painting class benefit package", "includes painting class benefit", "free painting class benefit", "painting class benefit-program", "painting-class benefit-program", "painting class benefit plan", "painting class benefit offered", "painting class benefits program", "painting class-benefit", "painting-class benefit", "painting-class-benefit", "painting class-benefit program", "painting class benefits package", "employee painting class benefits", "painting class benefits included", "painting-class benefits", "painting class benefits plan", "painting class benefits offered", "includes painting class benefits", "free painting class benefits", "a painting class benefit", "the painting class benefit", "(painting class benefit)", "painting class benefit?", "painting class benefit:", "painting class benefits program provided", "painting\u2013class benefit", "a painting class benefits", "the painting class benefits", "free painting class benefits program", "includes painting class benefit program", "free painting class benefit program", "painting class benefit available", "painting class benefits available", "employee painting class benefits program", "our painting class benefit", "with painting class benefit", "painting class\u2013benefit", "painting class benefit for employees", "painting class benefits for employees", "painting class benefit for all employees", "painting class benefit for staff", "painting class benefits for staff", "painting class benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["painting class benefits for all staff", "painting\u2014class benefit", "painting class\u2014benefit", "painting\u2014class benefits", "painting class\u2014benefits", "painting\u2013class benefits", "painting class\u2013benefits", "painting class-benefits", "painting-class-benefits", "painting class-benefits program", "painting-class benefits program", "painting class benefits for all employees", "painting-class benefit program", "painting-class benefit plan", "painting-class benefits plan", "painting class benefit programs", "painting class benefits programs", "painting class benefits-program", "painting\u2013class benefit program", "painting\u2014class benefit program", "a painting class benefit program", "the painting class benefit program", "a painting class benefits program", "painting\u2013class\u2013benefit", "painting\u2013class\u2013benefits", "painting\u2014class\u2014benefit", "painting class benefit for team", "painting class benefits for team", "painting class benefit for the team", "painting class benefits for the team", "including painting class benefit", "including painting class benefits", "includes a painting class benefit", "includes the painting class benefit", "including a painting class benefit", "including the painting class benefit", "your painting class benefit", "painting class benefit packages", "painting class benefit plans", "painting class benefits packages", "painting class benefits plans", "painting class benefit for everyone", "painting class benefits for everyone", "painting class benefit for members", "painting class benefit for workers", "painting\u2014class\u2014benefits", "painting class benefit for team members", "painting class benefits for team members", "painting class benefit for colleagues", "painting class benefits for colleagues", "painting class benefit for teammates", "painting class benefits for teammates", "painting class benefits for workers", "painting class benefit for all workers", "painting class benefit for personnel", "painting class benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("painting class benefit.").must).toEqual(onlySql);
  expect(post("painting  class benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
