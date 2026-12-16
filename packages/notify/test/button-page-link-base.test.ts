import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("buttonPageLink base", () => {
  test("a base with extra trailing slashes still builds one handoff path", () => {
    expect(buttonPageLink("T-234567", "https://ntwrk.party//")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", "https://ntwrk.party/")).toBe("https://ntwrk.party/t/T-234567");
  });

  test("a base carrying a query or fragment is refused instead of swallowing the handoff path", () => {
    expect(() => buttonPageLink("T-234567", "https://ntwrk.party?ref=sms")).toThrow(/query or a fragment/);
    expect(() => buttonPageLink("T-234567", "https://ntwrk.party#top")).toThrow(/query or a fragment/);
  });
});
