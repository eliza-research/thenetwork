import { describe, expect, test } from "vitest";
import { greenhouseJob } from "../src/services/jobs-wire.ts";

const job = (id: string) => ({
  id, title: "Engineer", location: "Remote", team: "Core", description: "Build",
  url: "https://example.com/jobs", postedAtMs: 1_700_000_000_000, company: "Example",
});

describe("greenhouseJob numeric id", () => {
  test("digit groups in one id do not merge into another job's id", () => {
    expect(greenhouseJob(job("job-1-2"), false, 0).id).not.toBe(greenhouseJob(job("job-12"), false, 1).id);
    expect(greenhouseJob(job("job-1-2"), false, 0).internal_job_id)
      .not.toBe(greenhouseJob(job("job-12"), false, 1).internal_job_id);
  });

  test("a plain numbered id keeps its number", () => {
    expect(greenhouseJob(job("gh-123"), false, 0).id).toBe(123);
    expect(greenhouseJob(job("job-7"), false, 3).id).toBe(7);
    expect(greenhouseJob(job("12345"), false, 0).id).toBe(12345);
  });
});
