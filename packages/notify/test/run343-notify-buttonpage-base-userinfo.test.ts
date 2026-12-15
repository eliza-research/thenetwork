import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("notify-buttonpage-base-userinfo", () => {
  test("notify-buttonpage-base-userinfo", () => {
    { expect(() => buttonPageLink("T-7F3K9Q", "https://user:secret@ntwrk.party")).toThrow(/userinfo/); }
    { expect(buttonPageLink("T-7F3K9Q", "https://ntwrk.party")).toContain("T-7F3K9Q"); }
    { expect(() => buttonPageLink("T-7F3K9Q", "user:pass@host.example/t")).toThrow(/userinfo/); }
    { expect(() => buttonPageLink("T-7F3K9Q", "http://ntwrk.party")).toThrow(/https/); }
  });
});
