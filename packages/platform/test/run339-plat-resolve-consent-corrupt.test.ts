import { describe, expect, test } from "vitest";
import { resolveConsent } from "../src/consent.ts";

describe("plat-resolve-consent-corrupt", () => {
  test("plat-resolve-consent-corrupt", () => {
    const ev = (state: string, at: number) => ({ e164: "+15551234567", app: "slop", state, source: "test", at }) as never;
    expect(resolveConsent({ app: ev("opted_in", NaN) })).toBe("opted_out");
    expect(resolveConsent({ app: ev("maybe", 1000) })).toBe("opted_out");
    expect(resolveConsent({ app: ev("opted_in", 1000) })).toBe("opted_in");
    expect(resolveConsent({})).toBeUndefined();
  });
});
