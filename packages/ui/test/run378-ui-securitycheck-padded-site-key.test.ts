import { describe, expect, test } from "vitest";
import { siteKeyOf } from "../src/components/SecurityCheck.tsx";

describe("ui-securitycheck-padded-site-key", () => {
  test("ui-securitycheck-padded-site-key", () => {
    expect(siteKeyOf("  0x-key  ")).toBe("0x-key");
    expect(siteKeyOf("   ")).toBe(""); expect(siteKeyOf("0x-key")).toBe("0x-key");
  });
});
