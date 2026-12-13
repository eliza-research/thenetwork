import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("buttonPageLink base handling", () => {
  test("ordinary and single-trailing-slash bases are unchanged", () => {
    expect(buttonPageLink("T-234567")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", "https://ntwrk.party/")).toBe("https://ntwrk.party/t/T-234567");
  });

  test("extra trailing slashes and padding do not leak into the link path", () => {
    expect(buttonPageLink("T-234567", "https://ntwrk.party///")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", " https://ntwrk.party/app// ")).toBe("https://ntwrk.party/app/t/T-234567");
  });

  test("a base carrying a query or fragment is refused instead of burying the token in it", () => {
    expect(() => buttonPageLink("T-234567", "https://ntwrk.party?x=1")).toThrow(/query or fragment/);
    expect(() => buttonPageLink("T-234567", "https://ntwrk.party#frag")).toThrow(/query or fragment/);
    expect(() => buttonPageLink("T-234567", "  ")).toThrow(/empty/);
  });
});
