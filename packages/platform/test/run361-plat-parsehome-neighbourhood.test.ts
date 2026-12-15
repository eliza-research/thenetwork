import { describe, expect, test } from "vitest";
import { parseHome } from "../src/accounts.ts";

describe("plat-parsehome-neighbourhood", () => {
  test("plat-parsehome-neighbourhood", () => {
    expect(parseHome({ homeCity: "Chicago", neighbourhood: "Logan Square" })?.neighborhood).toBe("Logan Square");
    expect(parseHome({ homeCity: "Chicago", neighborhood: "Logan Square", neighbourhood: "Logan Square" })).toBeUndefined();
    expect(parseHome({ homeCity: "Chicago", neighborhood: "Logan Square", neighbourhood: 42 })).toBeUndefined();
  });
});
