import { describe, expect, test } from "vitest";
import { activityAllAges } from "../src/packs/network/activities.ts";

const base = { allAges: true, ageMin: 13, riskClass: "low" as const };

describe("activityAllAges adult-tag guard", () => {
  test("an adult tag disqualifies an all-ages mark regardless of case or padding", () => {
    expect(activityAllAges({ ...base, tags: ["wine"] })).toBe(false);
    expect(activityAllAges({ ...base, tags: ["Wine"] })).toBe(false);
    expect(activityAllAges({ ...base, tags: [" hosting "] })).toBe(false);
    expect(activityAllAges({ ...base, tags: ["HOSTING"] })).toBe(false);
  });

  test("a low-risk activity with no adult tag stays all-ages", () => {
    expect(activityAllAges({ ...base, tags: ["dogs"] })).toBe(true);
  });
});
