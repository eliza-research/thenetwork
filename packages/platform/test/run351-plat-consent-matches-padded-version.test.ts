import { describe, expect, test } from "vitest";
import { consentMatches } from "../src/accounts.ts";

describe("plat-consent-matches-padded-version", () => {
  test("plat-consent-matches-padded-version", () => {
    const app = { consent: { version: "2026-10-08", text: "I agree to texts." } } as never;
    expect(consentMatches(app, { sms: true, version: " 2026-10-08 " } as never)).toBe(true);
    expect(consentMatches(app, { sms: true, version: "2020-01-01" } as never)).toBe(false);
  });
});
