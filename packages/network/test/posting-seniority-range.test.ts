import { expect, test } from "vitest";
import { postingProblem, type JobPosting } from "../src/jobs.ts";

const posting = (seniority?: number): JobPosting => ({
  id: "post-1", managerId: "manager-1", title: "data analyst", family: "data_analyst",
  ...(seniority !== undefined ? { seniority } : {}),
  openings: 1, payMin: 90, payMax: 120, mode: "remote",
  must: [], nice: [], status: "active", createdAt: 1, updatedAt: 1,
});

test("a posting seniority outside the 1-5 scale is refused like the other posting numbers", () => {
  // The peon schema documents seniority as 1 entry .. 5 principal, and the text
  // reader only ever produces that range. The staff API passes a JSON number
  // through, so the shared gate has to refuse values no candidate can match.
  for (const seniority of [0, 6, 10, -1, 2.5]) {
    expect(postingProblem(posting(seniority)), `seniority ${seniority}`).toBe("invalid_seniority");
  }
  for (const seniority of [1, 3, 5]) {
    expect(postingProblem(posting(seniority)), `seniority ${seniority}`).toBeUndefined();
  }
  expect(postingProblem(posting())).toBeUndefined();
});
