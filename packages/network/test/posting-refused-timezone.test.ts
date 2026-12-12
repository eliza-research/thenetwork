import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("refused posting timezone", () => {
  it("does not read a refused zone as the job timezone", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Pacific time, not Eastern").timezone).toBe("America/Los_Angeles");
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Eastern time, not Pacific").timezone).toBe("America/New_York");
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not Pacific time, Eastern").timezone).toBe("America/New_York");
  });

  it("keeps stated zones as they were", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Pacific time").timezone).toBe("America/Los_Angeles");
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Mountain time").timezone).toBe("America/Denver");
  });
});
