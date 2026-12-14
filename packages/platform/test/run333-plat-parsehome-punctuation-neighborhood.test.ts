import { describe, expect, test } from "vitest";
import { parseHome } from "../src/accounts.ts";

describe("plat-parsehome-punctuation-neighborhood", () => {
  test("plat-parsehome-punctuation-neighborhood", () => {
    expect(parseHome({ homeCity: "nyc", neighborhood: "..." })).toBeUndefined();
    expect(parseHome({ homeCity: "nyc", neighborhood: "Brooklyn" })?.neighborhood).toBe("Brooklyn");
  });
});
