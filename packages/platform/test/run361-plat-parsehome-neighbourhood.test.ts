import { describe, expect, test } from "vitest";
import { parseHome } from "../src/accounts.ts";

describe("plat-parsehome-neighbourhood", () => {
  test("plat-parsehome-neighbourhood", () => {
    expect(parseHome({ homeCity: "Chicago", neighbourhood: "Logan Square" })?.neighborhood).toBe("Logan Square");
  });
});
