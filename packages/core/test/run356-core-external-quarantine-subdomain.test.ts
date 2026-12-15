import { describe, expect, test } from "vitest";
import { validateExternalUrl } from "../src/externalRecs.ts";

describe("core-external-quarantine-subdomain", () => {
  test("core-external-quarantine-subdomain", () => {
    { expect(validateExternalUrl("https://www.eventbrite.com/e/x", new Set(["eventbrite.com"]))).toBeNull(); expect(validateExternalUrl("https://www.eventbrite.com/e/x", new Set([" EVENTBRITE.COM. "]))).toBeNull(); }
    { expect(validateExternalUrl("https://www.eventbrite.com/e/x", new Set(["other.test"]))).toBe("https://www.eventbrite.com/e/x"); }
  });
});
