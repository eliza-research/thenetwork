import { describe, expect, test } from "vitest";
import { consentMatches } from "../src/accounts.ts";

describe("plat-consent-wording-nonstring", () => {
  test("plat-consent-wording-nonstring", () => {
    const app = { consent: { version: "2026-10-08", text: "I agree to texts." } } as never;
    expect(consentMatches(app, { sms: true, wording: 42 } as never)).toBe(false);
    expect(consentMatches(app, { sms: true, wording: "I agree to texts." } as never)).toBe(true);
  });
});
