import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-landing-query", () => {
  test("plat-attribution-landing-query", () => {
    expect(parseAttribution({ landingPath: "/join?utm_source=qr" })?.landingPath).toBe("/join?utm_source=qr");
    expect(parseAttribution({ landingPath: "/" + "/evil.example/join" })).toBe("invalid");
    expect(parseAttribution({ landingPath: "/join" })?.landingPath).toBe("/join");
  });
});
