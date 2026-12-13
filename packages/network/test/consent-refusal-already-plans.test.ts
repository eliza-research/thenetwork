import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";
describe("consentOf already have plans", () => {
  test("already-planned phrasings read as no", () => {
    expect(consentOf("sorry, I already have plans").answer).toBe("no");
    expect(consentOf("I'm double-booked that night").answer).toBe("no");
    expect(consentOf("count me out").answer).toBe("no");
  });
});
