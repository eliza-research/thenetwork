import { describe, expect, test } from "vitest";
import { containsUrlOrBrandSpam } from "../src/externalMatchmaker.ts";

describe("matchmaker profile lures", () => {
  test("reads check/see/link profile lures as brand spam", () => {
    for (const sample of [
      "check my profile",
      "see my profile",
      "check out my profile",
      "link in my profile",
      "check our profile",
      "see our profile",
      "check my profile for more pics",
      "link in our profile",
      "look at my profile",
      "visit my profile",
      "go to my profile",
      "link on my profile",
      "link on our profile",
    ]) {
      expect(containsUrlOrBrandSpam(sample), sample).toBe(true);
    }
  });

  test("keeps bio lures blocked and plain profile mentions clean", () => {
    for (const sample of ["check my bio", "see my bio", "link in my bio", "check out my bio"]) {
      expect(containsUrlOrBrandSpam(sample), sample).toBe(true);
    }
    for (const sample of [
      "the profile you saved",
      "my profile picture is old",
      "update my profile",
      "see my profile picture",
      "check my profile picture",
      "look at my profile picture",
      "I updated my profile yesterday",
      "your profile looks great",
    ]) {
      expect(containsUrlOrBrandSpam(sample), sample).toBe(false);
    }
  });
});
