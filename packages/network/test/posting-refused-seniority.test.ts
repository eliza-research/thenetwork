import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("refused posting seniority", () => {
  it("does not read a refused level as the seniority", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not junior, senior level").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no interns, staff role").seniority).toBe(4);
  });

  it("keeps stated seniority as it was", () => {
    expect(parsePosting("hiring a senior data analyst, $90k-$120k, remote").seniority).toBe(3);
    expect(parsePosting("hiring a junior data analyst, $90k-$120k, remote").seniority).toBe(1);
    expect(parsePosting("hiring a principal data analyst, $90k-$120k, remote").seniority).toBe(5);
  });
});
