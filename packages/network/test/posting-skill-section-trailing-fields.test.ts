import { expect, test } from "vitest";
import { parsePosting, postingFromDraft, readPostingText } from "../src/jobs.ts";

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

test("the draft keeps job terms distinct from required, optional and refused skills", () => {
  const text = "Hiring a staff analyst, not level 5, mentor junior analysts. Required skills: SQL level 3, 3+ years of experience in Python preferred, no R required, $90,000-$120,000, remote, full-time, 2 openings. Preferred: dbt, Tableau not needed";
  const step = readPostingText(text, { postings: [], storedPosting: () => undefined, newId: "analytics" });
  expect(step?.ready).toBe(true);
  expect(postingFromDraft(step!.draft!, "manager", 1)).toMatchObject({
    seniority: 4, openings: 2, jobType: "full_time", mode: "remote", payMin: 90, payMax: 120,
    must: [{ skill: "sql", level: 3 }], nice: ["python", "dbt"],
  });
});

test("an optional experience skill alone never creates a required skill", () => {
  const draft = parsePosting("Hiring a data analyst. Must have: minimum of 3 years experience in SQL is a plus, Python isn't required");
  expect(draft.must).toBeUndefined();
  expect(draft.nice).toEqual(["sql"]);
});
