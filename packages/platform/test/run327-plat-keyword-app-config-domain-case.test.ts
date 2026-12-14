import { describe, expect, test } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("plat-keyword-app-config-domain-case", () => {
  test("plat-keyword-app-config-domain-case", () => {
    expect(keywordApp("ntwrk.party", { ntwrk: { id: "ntwrk", domain: "NTWRK.PARTY." } } as never)).toBe("ntwrk"); expect(keywordApp("join www.ntwrk.party", { ntwrk: { id: "ntwrk", domain: "NTWRK.PARTY." } } as never)).toBe("ntwrk");
    expect(keywordApp("slop.date")).toBe("slop");
  });
});
