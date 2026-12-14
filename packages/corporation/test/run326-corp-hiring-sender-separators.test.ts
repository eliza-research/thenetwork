import { describe, expect, test } from "vitest";
import { assertEnterpriseSenderIsolation } from "../src/hiring/engine.ts";

describe("corp-hiring-sender-separators", () => {
  test("corp-hiring-sender-separators", () => {
    expect(assertEnterpriseSenderIsolation("BrandNetworkTalent" as never, "brand_slop").ok).toBe(false); expect(assertEnterpriseSenderIsolation("BrandNetworkTalent" as never, "slop-date").ok).toBe(false); expect(assertEnterpriseSenderIsolation("BrandNetworkTalent" as never, "slopdate").ok).toBe(false);
    expect(assertEnterpriseSenderIsolation("BrandNetworkTalent" as never, "ntwrk.work").ok).toBe(true); expect(assertEnterpriseSenderIsolation("BrandNetworkTalent" as never, "slop.date").ok).toBe(false);
  });
});
