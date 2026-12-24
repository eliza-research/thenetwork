import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("buttonPageLink base", () => {
  test("several trailing slashes and padding do not double the token path", () => {
    expect(buttonPageLink("T-234567", "https://ntwrk.party///")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", " https://ntwrk.party/ ")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567")).toBe("https://ntwrk.party/t/T-234567");
  });
});
