import { describe, expect, test } from "vitest";
import { validateExternalUrl } from "../src/externalRecs.ts";

describe("core-external-quarantine-host-spelling", () => {
  test("core-external-quarantine-host-spelling", () => {
    expect(validateExternalUrl("https://example.test/x", new Set(["EXAMPLE.TEST."]))).toBeNull(); expect(validateExternalUrl("https://example.test/x", new Set([" example.test "]))).toBeNull();
    expect(validateExternalUrl("https://example.test/x", new Set(["other.test"]))).toBe("https://example.test/x"); expect(validateExternalUrl("https://example.test/x")).toBe("https://example.test/x");
  });
});
