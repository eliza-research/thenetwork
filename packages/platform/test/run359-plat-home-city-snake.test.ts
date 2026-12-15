import { describe, expect, test } from "vitest";
import { parseHome } from "../src/accounts.ts";

describe("plat-home-city-snake", () => {
  test("plat-home-city-snake", () => {
    expect(parseHome({ home_city: "Chicago" })?.homeCity).toBe("chicago");
  });
});
