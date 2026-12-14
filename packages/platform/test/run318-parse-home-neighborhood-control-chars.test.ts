import { describe, expect, test } from "vitest";
import { parseHome } from "../src/accounts.ts";

describe("parse-home-neighborhood-control-chars", () => {
  test("parse-home-neighborhood-control-chars", () => {
    expect(parseHome({ homeCity: "nyc", neighborhood: "Chelsea\u0007" })).toBeUndefined();
    expect(parseHome({ homeCity: "nyc", neighborhood: " Chelsea " })).toEqual({ homeCity: "nyc", neighborhood: "Chelsea" });
  });
});
