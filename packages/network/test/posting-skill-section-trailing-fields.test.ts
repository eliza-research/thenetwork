import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("pay and mode after a skill list are not saved as skills", () => {
  expect(parsePosting("hiring a data analyst, must have SQL, nice to have Python, $70k-$90k, remote").nice).toEqual(["python"]);
  expect(parsePosting("hiring a data analyst, must have SQL and Python, $70k-$90k, remote").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
});

test("stated skills are unchanged", () => {
  expect(parsePosting("hiring a data analyst, must have SQL, Python. $70k-$90k, remote").must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "python", level: 2 },
  ]);
  expect(parsePosting("hiring a data analyst, nice to have Python, Tableau, $70k-$90k, hybrid in Brooklyn").nice).toEqual(["python", "tableau"]);
});

test("openings, timezone, job type, sponsorship and area after a skill list are not skills", () => {
  const must = [{ skill: "sql", level: 2 }];
  for (const tail of ["2 openings", "Eastern time", "full-time", "sponsorship available", "Brooklyn"]) {
    expect(parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`).must, tail).toEqual(must);
  }
});
