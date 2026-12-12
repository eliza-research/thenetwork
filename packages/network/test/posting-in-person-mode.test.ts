import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("hyphenated in-person posting mode", () => {
  it("reads in-person as onsite like the spaced form", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, in-person in Brooklyn")?.mode).toBe("onsite");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, in person in Brooklyn")?.mode).toBe("onsite");
  });

  it("keeps a refused in-person mode refused", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, not in-person, remote")?.mode).toBe("remote");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote")?.mode).toBe("remote");
  });
});
