import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("platform-attribution-control-chars", () => {
  test("platform-attribution-control-chars", () => {
    expect(parseAttribution({ utmSource: "news\tletter" })).toBe("invalid");
    expect(parseAttribution({ utmSource: "news\u0007letter" })).toBe("invalid");
    expect(parseAttribution({ utmSource: "newsletter" })).toEqual({ utmSource: "newsletter" });
  });
});
