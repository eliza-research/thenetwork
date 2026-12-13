import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";
describe("validateUnderstood enum spelling", () => {
  test("padded, capitalised and spaced enum values validate canonically", () => {
    const out = validateUnderstood({
      consent: " Yes ", datingGoal: "Long Term",
      work: { mode: "Jobs", side: "Seeking", commitment: "nights and weekends" },
      exchange: { side: "Offering", category: "Community Adult" },
    });
    expect(out.consent).toBe("yes");
    expect(out.datingGoal).toBe("long_term");
    expect(out.work).toEqual({ mode: "jobs", side: "seeking", commitment: "nights_and_weekends" });
    expect(out.exchange).toEqual({ side: "offering", category: "community_adult" });
    expect(() => validateUnderstood({ consent: "maybe" })).toThrow("bad_consent");
  });
});
