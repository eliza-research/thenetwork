import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("refused posting level", () => {
  it("does not read a refused numeric level as the seniority", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not level 2, level 4").seniority).toBe(4);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no longer level 2, level 4").seniority).toBe(4);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, never level 2, level 4").seniority).toBe(4);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not level 2").seniority).toBeUndefined();
  });

  it("does not read a no-longer seniority word as the seniority", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no longer junior, senior").seniority).toBe(3);
  });

  it("keeps stated seniority as it was", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, level 4").seniority).toBe(4);
    expect(parsePosting("hiring a senior data analyst, $90k-$120k, remote").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no longer remote, senior").seniority).toBe(3);
  });
});
