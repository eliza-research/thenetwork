import { describe, expect, it } from "vitest";
import { classify, extractCofounderDetails, availabilityTags, venueFeedbackOf, consentOf, extractProfile, feedbackOf } from "../src/classify.ts";

describe("hyphenated front-end cofounder", () => {
  it("affirms and role-tags like the unhyphenated form", () => {
    expect(classify("I'm looking for a front-end cofounder").cofounderAffirmed).toBe(true);
    expect(extractCofounderDetails("I'm looking for a front-end cofounder").seekingRole).toBe("technical");
    expect(classify("I want a back-end cofounder").cofounderAffirmed).toBe(true);
    expect(extractCofounderDetails("I want a back-end cofounder").seekingRole).toBe("technical");
    expect(classify("I'm looking for a frontend cofounder").cofounderAffirmed).toBe(true);
  });
});
