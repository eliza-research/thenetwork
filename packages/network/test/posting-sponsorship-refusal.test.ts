import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting sponsorship refusal", () => {
  test("reads a plain sponsorship refusal as no sponsorship", () => {
    expect(parsePosting("We do not offer visa sponsorship for this role.").sponsors).toBe(false);
    expect(parsePosting("Sponsorship is not available.").sponsors).toBe(false);
    expect(parsePosting("Visa sponsorship unavailable.").sponsors).toBe(false);
    expect(parsePosting("We are unable to sponsor candidates.").sponsors).toBe(false);
    expect(parsePosting("We won't offer sponsorship.").sponsors).toBe(false);
    expect(parsePosting("Visa sponsorship is available.").sponsors).toBe(true);
    expect(parsePosting("We can sponsor H-1B visas.").sponsors).toBe(true);
    expect(parsePosting("Sponsorship is available elsewhere. We do not offer sponsorship for this role.").sponsors).toBe(false);
    expect(parsePosting("Discuss visa sponsorship at the interview.").sponsors).toBeUndefined();
  });
});
