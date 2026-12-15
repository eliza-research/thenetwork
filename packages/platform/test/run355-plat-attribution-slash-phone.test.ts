import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-slash-phone", () => {
  test("plat-attribution-slash-phone", () => {
    expect(parseAttribution({ utmSource: "call 212/555/0101" })).toBe("invalid");
    expect(parseAttribution({ utmSource: "spring-flyer" })).toEqual({ utmSource: "spring-flyer" });
  });
});
