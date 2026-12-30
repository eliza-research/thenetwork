import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("refused posting openings", () => {
  it("does not read a no-longer opening count as the posting openings", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no longer 2 openings, now 3 openings").openings).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, never 2 openings, 3 openings").openings).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no longer x2, x3").openings).toBe(3);
  });

  it("keeps a stated opening count as it was", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, 2 openings").openings).toBe(2);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not remote, 2 openings, hybrid in Brooklyn").openings).toBe(2);
  });
});
