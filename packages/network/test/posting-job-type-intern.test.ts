import { expect, test } from "vitest";
import { parsePosting, postingFromDraft, postingReplyQualified, readPostingText } from "../src/jobs.ts";

test("intern reads as the internship job type it states", () => {
  expect(parsePosting("We're hiring a data analyst intern, $90k-$120k, remote").jobType).toBe("internship");
  expect(parsePosting("Intern role: data analyst, $90k-$120k, remote").jobType).toBe("internship");
  expect(parsePosting("We're hiring summer interns, $90k-$120k, remote").jobType).toBe("internship");
});

test("existing job types and refusals are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, internship, $90k-$120k, remote").jobType).toBe("internship");
  expect(parsePosting("We're hiring a data analyst, not an intern, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, no interns, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring an internal tools engineer, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, contract, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

test("a lead who mentors interns or rules out an internship keeps the advertised level", () => {
  for (const detail of [
    "mentoring interns", "mentoring an intern", "who manages her interns", "training his intern",
    "supervising contractors and interns", "working with our interns", "for our internship program", "previous internship required",
    "not an intern", "not a paid internship", "no summer interns", "interns not eligible",
  ]) {
    const step = readPostingText("We're hiring a lead designer " + detail + ", $90k-$120k, remote", {
      postings: [], storedPosting: () => undefined, newId: "design",
    });
    expect(step?.ready, detail).toBe(true);
    const saved = postingFromDraft(step!.draft!, "manager", 1);
    expect(saved?.seniority, detail).toBe(4);
    expect(saved?.jobType, detail).toBeUndefined();
  }
  expect(postingReplyQualified("Yes, non-intern", { jobType: "internship" })).toBe(true);
});

test("a plural hiring request preserves the intern level and an explicit level wins", () => {
  expect(parsePosting("We're hiring two engineering interns, $90k-$120k, remote")).toMatchObject({
    jobType: "internship", seniority: 1, openings: 2,
  });
  expect(parsePosting("We're hiring a customer support intern").jobType).toBe("internship");
  expect(parsePosting("We're hiring summer interns, level 2")).toMatchObject({ jobType: "internship", seniority: 2 });
});
