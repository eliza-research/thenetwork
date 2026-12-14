import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-referrer-host", () => {
  test("plat-attribution-referrer-host", () => {
    expect(parseAttribution({ referrerHost: "https://Example.COM/path" })).toBe("invalid"); expect(parseAttribution({ referrerHost: "example.com/path" })).toBe("invalid");
    expect(parseAttribution({ referrerHost: "Example.COM" })).toEqual({ referrerHost: "example.com" });
  });
});
