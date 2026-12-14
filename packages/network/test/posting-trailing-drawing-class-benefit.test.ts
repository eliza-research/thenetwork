import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["drawing class benefit", "drawing class benefit program", "drawing class provided benefit", "drawing class allowance benefit", "drawing class stipend benefit", "drawing class coverage benefit", "drawing class perk benefit program", "drawing class access benefit program", "drawing class benefit provided", "employee drawing class benefit", "drawing class benefit program provided", "drawing class benefits", "drawing class benefit included", "drawing class benefit package", "includes drawing class benefit", "free drawing class benefit", "drawing class benefit-program", "drawing-class benefit-program", "drawing class benefit plan", "drawing class benefit offered", "drawing class benefits program", "drawing class-benefit", "drawing-class benefit", "drawing-class-benefit", "drawing class-benefit program", "drawing class benefits package", "employee drawing class benefits", "drawing class benefits included", "drawing-class benefits", "drawing class benefits plan", "drawing class benefits offered", "includes drawing class benefits", "free drawing class benefits", "a drawing class benefit", "the drawing class benefit", "(drawing class benefit)", "drawing class benefit?", "drawing class benefit:", "drawing class benefits program provided", "drawing\u2013class benefit", "a drawing class benefits", "the drawing class benefits", "free drawing class benefits program", "includes drawing class benefit program", "free drawing class benefit program", "drawing class benefit available", "drawing class benefits available", "employee drawing class benefits program", "our drawing class benefit", "with drawing class benefit", "drawing class\u2013benefit", "drawing class benefit for employees", "drawing class benefits for employees", "drawing class benefit for all employees", "drawing class benefits for all employees", "drawing class benefit for staff", "drawing class benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["drawing class benefit for all staff", "drawing class benefits for all staff", "drawing\u2014class benefit", "drawing class\u2014benefit", "drawing\u2014class benefits", "drawing class\u2014benefits", "drawing\u2013class benefits", "drawing class\u2013benefits", "drawing class-benefits", "drawing-class-benefits", "drawing class-benefits program", "drawing-class benefits program", "drawing-class benefit program", "drawing-class benefit plan", "drawing-class benefits plan", "drawing class benefit programs", "drawing class benefits programs", "drawing class benefits-program", "drawing\u2013class benefit program", "drawing\u2014class benefit program", "a drawing class benefit program", "the drawing class benefit program", "a drawing class benefits program", "drawing\u2013class\u2013benefit", "drawing\u2013class\u2013benefits", "drawing\u2014class\u2014benefit", "drawing class benefit for team", "drawing class benefits for team", "drawing class benefit for the team", "drawing class benefits for the team", "including drawing class benefit", "including drawing class benefits", "includes a drawing class benefit", "includes the drawing class benefit", "including a drawing class benefit", "including the drawing class benefit", "your drawing class benefit", "drawing class benefit packages", "drawing class benefit plans", "drawing class benefits packages", "drawing class benefits plans", "drawing class benefit for everyone", "drawing class benefits for everyone", "drawing class benefit for members", "drawing class benefit for workers", "drawing\u2014class\u2014benefits", "drawing class benefit for team members", "drawing class benefits for team members", "drawing class benefit for colleagues", "drawing class benefits for colleagues", "drawing class benefit for teammates", "drawing class benefits for teammates", "drawing class benefits for workers", "drawing class benefit for all workers", "drawing class benefit for personnel", "drawing class benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("drawing class benefit.").must).toEqual(onlySql);
  expect(post("drawing  class benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
