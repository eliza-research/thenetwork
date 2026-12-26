import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("parseAttribution referrerHost", () => {
  test("a plain host with an optional port parses", () => {
    const attribution = { referrerHost: "[::1]:8080", landingPath: "/join/nyc" };
    expect(parseAttribution(attribution)).toEqual(attribution);
    expect(parseAttribution({ ...attribution, landingPath: "//elsewhere.example" })).toBe("invalid");
    expect(parseAttribution({ referrerHost: "example.com" })).toEqual({ referrerHost: "example.com" });
    expect(parseAttribution({ referrerHost: "sub.example.com:8080" })).toEqual({ referrerHost: "sub.example.com:8080" });
  });
  test("URLs, paths and bad ports are invalid", () => {
    for (const referrerHost of ["https://evil.example/path?x=1", "evil.example:8080/admin", "evil.example:99999", "user@evil.example", "two..dots", "[::bad::]", "host.example?key", "host.example:65536"]) {
      expect(parseAttribution({ referrerHost })).toBe("invalid");
    }
  });
  test("control characters in any value are invalid", () => {
    expect(parseAttribution({ referrerHost: "host.example\n" })).toBe("invalid");
    expect(parseAttribution({ utmSource: "a\u0007b" })).toBe("invalid");
    expect(parseAttribution({ utmSource: "a\u001bb" })).toBe("invalid");
  });
});
