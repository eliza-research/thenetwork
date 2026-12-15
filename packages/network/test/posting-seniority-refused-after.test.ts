import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting seniority refused after its name", () => {
  it("does not read a level ruled out after its name as the seniority", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, junior not required, senior welcome").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, entry-level is not required, staff role").seniority).toBe(4);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, mid-level experience is not needed, principal role").seniority).toBe(5);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, new grads are not required").seniority).toBeUndefined();
  });

  it("keeps stated and refused-before seniority readings as they were", () => {
    expect(parsePosting("hiring a senior data analyst, $90k-$120k, remote").seniority).toBe(3);
    expect(parsePosting("hiring a junior data analyst, $90k-$120k, remote").seniority).toBe(1);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not junior, senior level").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, senior experience required").seniority).toBe(3);
  });
});
