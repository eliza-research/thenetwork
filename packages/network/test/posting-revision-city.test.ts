import { describe, expect, test } from "vitest";
import { postingRevision, type JobPosting } from "../src/jobs.ts";

const stored: JobPosting = {
  id: "job-1", managerId: "mgr", title: "data analyst", family: "data_analyst",
  openings: 2, payMin: 90, payMax: 120, mode: "hybrid", area: "downtown", city: "nyc",
  must: [{ skill: "sql", level: 2 }], nice: [], status: "active", createdAt: 1, updatedAt: 1,
};

describe("posting revision", () => {
  test("a city-only change gives a different revision", () => {
    expect(postingRevision({ ...stored, city: "sf" })).not.toBe(postingRevision(stored));
    expect(postingRevision({ ...stored, city: undefined })).not.toBe(postingRevision(stored));
  });

  test("a manager-only change gives a different revision", () => {
    expect(postingRevision({ ...stored, managerId: "other" })).not.toBe(postingRevision(stored));
  });

  test("the same posting keeps the same revision", () => {
    expect(postingRevision({ ...stored })).toBe(postingRevision(stored));
  });
});
