import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("notify-buttonpage-base-normalise", () => {
  test("notify-buttonpage-base-normalise", () => {
    expect(buttonPageLink("T-ABC234", " https://ntwrk.party/// ")).toBe("https://ntwrk.party/t/T-ABC234");
    expect(() => buttonPageLink("T-ABC234", "   ")).toThrow(/blank/);
    expect(buttonPageLink("T-ABC234")).toBe("https://ntwrk.party/t/T-ABC234");
  });
});
