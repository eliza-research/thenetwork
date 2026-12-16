import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("coordinated refused posting lists", () => {
  it("does not read a refused level list as the seniority", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not junior or mid-level, senior level").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not senior or principal").seniority).toBeUndefined();
  });

  it("does not read a refused job-type list as the job type", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not full-time or part-time, contract").jobType).toBe("contract");
  });

  it("keeps stated seniority and job type as they were", () => {
    expect(parsePosting("hiring a senior data analyst, $90k-$120k, remote").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not junior, senior level").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, full-time or part-time").jobType).toBe("full_time");
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not full-time, part-time").jobType).toBe("part_time");
  });
});
