import { describe, expect, test } from "vitest";
import { validateExternalUrl } from "../src/externalRecs.ts";
describe("validateExternalUrl quarantine spelling", () => {
  test("quarantined domains match regardless of padding or case", () => {
    const url = "https://www.nycgovparks.org/events/sketch";
    expect(validateExternalUrl(url, new Set([" WWW.NYCGOVPARKS.ORG "]))).toBeNull();
    expect(validateExternalUrl(url, new Set(["www.nycgovparks.org"]))).toBeNull();
    expect(validateExternalUrl(url, new Set(["example.org"]))).toBe(url);
  });
});
